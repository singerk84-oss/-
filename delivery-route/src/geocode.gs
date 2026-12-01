/**
 * geocode.gs — 주소 → 좌표 변환(카카오 로컬 API)과 캐시
 *
 * 좌표는 거래처 시트 위도·경도 칸에 저장되므로 시트 자체가 영구 캐시다.
 * 좌표를 구한 주소를 함께 기록해 두고(거래처 '좌표주소' 칸, 설정 '회사좌표주소'),
 * 위도·경도가 비었거나 지금 주소가 기록과 다르면 다시 변환한다.
 * 좌표를 손으로 고칠 때는 위도·경도만 고치면 된다(주소가 그대로면 덮어쓰지 않음).
 */

var KAKAO_LOCAL_ADDRESS = 'https://dapi.kakao.com/v2/local/search/address.json';
var KAKAO_LOCAL_KEYWORD = 'https://dapi.kakao.com/v2/local/search/keyword.json';

function kakaoKey_() {
  var key = getProp_('KAKAO_REST_KEY');
  if (!key) throw new Error('스크립트 속성 KAKAO_REST_KEY가 없습니다. 카카오 REST API 키를 등록하세요.');
  return key;
}

/**
 * 재시도가 포함된 HTTP 호출. 실패 시 오류로그에 남기고 예외를 던진다.
 * 4xx(요청 오류)는 재시도해도 같으므로 바로 실패 처리한다(429 제외).
 */
function fetchJsonWithRetry_(url, options, kind) {
  options = options || {};
  options.muteHttpExceptions = true;
  var lastErr = '';
  for (var attempt = 1; attempt <= API_RETRY; attempt++) {
    try {
      var res = UrlFetchApp.fetch(url, options);
      var code = res.getResponseCode();
      var body = res.getContentText();
      if (code >= 200 && code < 300) return JSON.parse(body);
      lastErr = 'HTTP ' + code + ' ' + body.slice(0, 300);
      if (code >= 400 && code < 500 && code !== 429) break;
    } catch (e) {
      lastErr = String(e);
    }
    if (attempt < API_RETRY) Utilities.sleep(API_RETRY_WAIT_MS * attempt);
  }
  logError_(kind, url.split('?')[0] + ' 실패: ' + lastErr);
  throw new Error(kind + ' 실패: ' + lastErr);
}

function kakaoGet_(url, kind) {
  return fetchJsonWithRetry_(url, {
    method: 'get',
    headers: { Authorization: 'KakaoAK ' + kakaoKey_() }
  }, kind);
}

/** 좌표출처 값 */
var GEO_SRC_KAKAO = '카카오';
var GEO_SRC_GOOGLE = '구글';
var GEO_SRC_GUESS = '구글추정'; // 카카오가 못 찾아 구글로 대신 찾은 좌표(도로 위 임의 지점일 수 있음)

/**
 * 주소 1건 → {lat, lng, source} 또는 null.
 * KAKAO_REST_KEY가 있으면 카카오 로컬 API(주소 → 키워드 순), 못 찾으면 구글 지오코더로 대신 찾는다(source=구글추정).
 * 키가 없으면 Apps Script 기본 구글 지오코더를 쓴다.
 */
function geocodeAddress(address) {
  if (!getProp_('KAKAO_REST_KEY')) {
    var g0 = googleGeocode_(address);
    return g0 && { lat: g0.lat, lng: g0.lng, source: GEO_SRC_GOOGLE };
  }
  var q = encodeURIComponent(address);
  var r = kakaoGet_(KAKAO_LOCAL_ADDRESS + '?query=' + q, '주소검색');
  var doc = r.documents && r.documents[0];
  if (!doc) {
    r = kakaoGet_(KAKAO_LOCAL_KEYWORD + '?query=' + q, '키워드검색');
    doc = r.documents && r.documents[0];
  }
  if (doc) return { lat: Number(doc.y), lng: Number(doc.x), source: GEO_SRC_KAKAO };
  var g;
  try {
    g = googleGeocode_(address);
  } catch (e) {
    return null; // 구글 대체 검색 실패는 '결과 없음'으로 본다(카카오는 정상 동작 중)
  }
  return g && { lat: g.lat, lng: g.lng, source: GEO_SRC_GUESS };
}

/**
 * 회사와 거래처 좌표를 채우고, 서로 다른 주소가 같은 좌표로 잡힌 곳을 표시한다.
 * @param {{onlyMissing:boolean}=} opts onlyMissing: 위도·경도가 빈 곳만 변환(운행 중 매입 추가에서 사용 —
 *   운행 중에는 기존 거래처 좌표를 바꾸지 않는다)
 * API 자체가 실패하면(키 오류·사용 설정 꺼짐·통신 장애) 기존 좌표는 그대로 두고 남은 변환을 멈춘다.
 * @return {{done:number, failed:string[], duplicates:string[][], guessed:string[], apiError:string}}
 *   duplicates: 같은 좌표 묶음(이름 목록, 회사는 '회사'), guessed: 구글 추정 좌표인 곳
 */
function geocodeAll(opts) {
  var onlyMissing = !!(opts && opts.onlyMissing);
  var done = 0;
  var failed = [];
  var apiError = '';
  var needs = function (addr, geoAddr, lat, lng) {
    if (lat === null || lng === null) return true;
    return !onlyMissing && normAddress(addr) !== normAddress(geoAddr);
  };

  var s = readSettings_();
  if (s.companyAddress && needs(s.companyAddress, s.companyGeoAddress, s.companyLat, s.companyLng)) {
    var c = safeGeocode_(s.companyAddress);
    if (c && c.error) {
      apiError = c.error;
    } else if (c) {
      writeSetting_('회사위도', c.lat);
      writeSetting_('회사경도', c.lng);
      writeSetting_('회사좌표주소', normAddress(s.companyAddress));
      writeSetting_('회사좌표출처', c.source || '');
      done++;
    } else {
      // 주소가 바뀌었는데 못 찾으면 예전 좌표를 지운다(다른 곳 좌표로 배차하지 않도록)
      writeSetting_('회사위도', '');
      writeSetting_('회사경도', '');
      writeSetting_('회사좌표주소', '');
      writeSetting_('회사좌표출처', '');
      failed.push('회사(' + s.companyAddress + ')');
    }
  }

  var sh = getSheet_(SHEET.CUSTOMERS);
  ensureOptionalColumnsOf_(sh);
  readTable_(SHEET.CUSTOMERS).forEach(function (row) {
    var addr = normAddress(row['주소']);
    if (!addr) return;
    if (apiError) return;
    if (!needs(addr, row['좌표주소'], toNumber(row['위도'], null), toNumber(row['경도'], null))) return;
    var g = safeGeocode_(addr);
    if (g && g.error) {
      apiError = g.error;
    } else if (g) {
      var patch = { '위도': g.lat, '경도': g.lng, '좌표주소': addr, '좌표출처': g.source || '' };
      if (row['체류시간(분)'] === '') patch['체류시간(분)'] = s.defaultStayMin;
      updateRow_(sh, row._row, patch);
      done++;
    } else {
      updateRow_(sh, row._row, { '위도': '', '경도': '', '좌표주소': '', '좌표출처': '' });
      failed.push(row['거래처명'] + '(' + addr + ')');
    }
  });

  var marks = markCoordChecks_();
  return { done: done, failed: failed, duplicates: marks.duplicates, guessed: marks.guessed, apiError: apiError };
}

/**
 * 거래처 '좌표확인' 칸 표시(해당 없으면 칸을 비움):
 *  - 구글 추정 좌표(좌표출처=구글추정)
 *  - 서로 다른 주소가 같은 좌표
 * 좌표를 손으로 고친 뒤에는 좌표출처를 '수동'으로 바꾸면 추정 표시가 사라진다.
 * @return {{duplicates:string[][], guessed:string[]}}
 */
function markCoordChecks_() {
  var s = readSettings_();
  var COMPANY = '회사';
  var points = [{ name: COMPANY, address: s.companyAddress, lat: s.companyLat, lng: s.companyLng }];
  var rows = readTable_(SHEET.CUSTOMERS);
  rows.forEach(function (r) {
    points.push({ name: String(r['거래처명']).trim(), address: r['주소'],
      lat: toNumber(r['위도'], null), lng: toNumber(r['경도'], null) });
  });
  var groups = sameCoordGroups(points);
  var note = {};
  var add = function (name, text) { note[name] = (note[name] ? note[name] + ' / ' : '') + text; };
  var guessed = [];
  if (s.companyLat !== null && s.companyGeoSource === GEO_SRC_GUESS) guessed.push(COMPANY);
  rows.forEach(function (r) {
    if (String(r['좌표출처'] || '').trim() === GEO_SRC_GUESS && toNumber(r['위도'], null) !== null) {
      var name = String(r['거래처명']).trim();
      guessed.push(name);
      add(name, '주소 확인 필요: 구글 추정 좌표(카카오에서 주소를 못 찾음)');
    }
  });
  groups.forEach(function (g) {
    g.forEach(function (name) {
      add(name, '주소 확인 필요: 같은 좌표 - ' + g.filter(function (n) { return n !== name; }).join(', '));
    });
  });
  var sh = getSheet_(SHEET.CUSTOMERS);
  rows.forEach(function (r) {
    var v = note[String(r['거래처명']).trim()] || '';
    if (String(r['좌표확인'] || '') !== v) updateRow_(sh, r._row, { '좌표확인': v });
  });
  return { duplicates: groups, guessed: guessed };
}

/** 주소 1건 → {lat,lng} | null(검색 결과 없음) | {error:메시지}(API 실패) */
function safeGeocode_(addr) {
  try {
    var g = geocodeAddress(addr);
    if (!g) logError_('주소검색', '결과 없음: ' + addr);
    return g;
  } catch (e) {
    return { error: String(e && e.message ? e.message : e) };
  }
}

/** 구글 지오코더(Apps Script Maps 서비스, 별도 키 불필요) */
function googleGeocode_(address) {
  var r;
  try {
    r = Maps.newGeocoder().setRegion('kr').setLanguage('ko').geocode(address);
  } catch (e) {
    logError_('주소검색(구글)', address + ': ' + e);
    throw e;
  }
  var hit = r && r.status === 'OK' && r.results && r.results[0];
  if (!hit) return null;
  return { lat: hit.geometry.location.lat, lng: hit.geometry.location.lng };
}
