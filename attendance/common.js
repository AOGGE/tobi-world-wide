const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function say(id, text, type) { $(id).textContent = text; $(id).className = 'notice ' + (type || ''); }
async function api(body) {
  let data;
  try {
    const res = await fetch('/api/attendance', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
    data = await res.json();
  } catch (e) { throw new Error('Network problem. Check your data connection and try again.'); }
  if (!data.ok) { const err = new Error(data.error || 'Something went wrong. Please try again.'); err.signedOut = data.signedOut; throw err; }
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
