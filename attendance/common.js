const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function say(id, text, type) { $(id).textContent = text; $(id).className = 'notice ' + (type || ''); }
async function api(body) {
  if (!API_URL.startsWith('https://')) throw new Error('Setup not finished: add your Web App URL in config.js.');
  let data;
  try {
    // text/plain avoids a CORS preflight, which Apps Script cannot answer
    const res = await fetch(API_URL, {method:'POST', headers:{'Content-Type':'text/plain;charset=utf-8'}, body:JSON.stringify(body)});
    data = await res.json();
  } catch (e) { throw new Error('Network problem. Check your data connection and try again.'); }
  if (!data.ok) throw new Error(data.error);
  return data;
}
// Watches GPS for up to 15s and keeps the most accurate reading.
function bestLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('This browser does not support location.'));
    let best = null, finished = false, watch = null;
    const done = err => {
      if (finished) return; finished = true;
      clearTimeout(timer); if (watch !== null) navigator.geolocation.clearWatch(watch);
      if (best) resolve(best);
      else reject(new Error(err && err.code === 1 ? 'Location permission denied. Allow location for this site, then retry.' : 'Could not get your location. Turn on GPS and retry.'));
    };
    const timer = setTimeout(done, 15000);
    watch = navigator.geolocation.watchPosition(p => {
      if (!best || p.coords.accuracy < best.accuracy) best = {lat:p.coords.latitude, lng:p.coords.longitude, accuracy:p.coords.accuracy};
      if (best.accuracy <= 25) done();
    }, e => { if (e.code === 1) done(e); }, {enableHighAccuracy:true, maximumAge:0});
    if (finished) navigator.geolocation.clearWatch(watch);
  });
}
