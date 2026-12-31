import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

export async function initMobilitySchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ride_tickets (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      booking_id UUID NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','used','revoked')),
      issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      used_at TIMESTAMPTZ,
      verified_by UUID REFERENCES users(id)
    );
    CREATE TABLE IF NOT EXISTS ride_pools (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      owner_id UUID NOT NULL REFERENCES users(id),
      origin TEXT NOT NULL,
      destination TEXT NOT NULL,
      departure_at TIMESTAMPTZ NOT NULL,
      seats_total INTEGER NOT NULL CHECK(seats_total BETWEEN 2 AND 8),
      seats_available INTEGER NOT NULL CHECK(seats_available BETWEEN 0 AND 8),
      estimated_cost_kobo INTEGER CHECK(estimated_cost_kobo IS NULL OR estimated_cost_kobo>=0),
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','full','closed','departed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS ride_pool_members (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      pool_id UUID NOT NULL REFERENCES ride_pools(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      seats INTEGER NOT NULL DEFAULT 1 CHECK(seats BETWEEN 1 AND 4),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(pool_id,user_id)
    );
    ALTER TABLE ride_pools ADD COLUMN IF NOT EXISTS estimated_cost_kobo INTEGER;
    CREATE INDEX IF NOT EXISTS ride_pools_search_idx ON ride_pools(status,departure_at);
    CREATE TABLE IF NOT EXISTS ride_pool_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      pool_id UUID NOT NULL REFERENCES ride_pools(id) ON DELETE CASCADE,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 2000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS ride_pool_messages_history_idx ON ride_pool_messages(pool_id,created_at);
    CREATE TABLE IF NOT EXISTS keke_driver_status (
      provider_id UUID PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      is_online BOOLEAN NOT NULL DEFAULT false,
      latitude DOUBLE PRECISION,
      longitude DOUBLE PRECISION,
      last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS keke_ride_requests (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      rider_id UUID REFERENCES users(id),
      rider_name TEXT,
      rider_phone TEXT,
      guest_access_hash TEXT,
      provider_id UUID REFERENCES providers(id),
      driver_id UUID REFERENCES users(id),
      pickup_label TEXT NOT NULL,
      pickup_lat DOUBLE PRECISION NOT NULL,
      pickup_lng DOUBLE PRECISION NOT NULL,
      destination_label TEXT NOT NULL,
      destination_lat DOUBLE PRECISION NOT NULL,
      destination_lng DOUBLE PRECISION NOT NULL,
      fare_estimate_kobo INTEGER CHECK(fare_estimate_kobo IS NULL OR fare_estimate_kobo>=0),
      status TEXT NOT NULL DEFAULT 'searching' CHECK(status IN ('searching','offered','accepted','arrived','in_progress','completed','cancelled','expired')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE keke_ride_requests ALTER COLUMN rider_id DROP NOT NULL;
    ALTER TABLE keke_ride_requests ADD COLUMN IF NOT EXISTS rider_name TEXT;
    ALTER TABLE keke_ride_requests ADD COLUMN IF NOT EXISTS rider_phone TEXT;
    ALTER TABLE keke_ride_requests ADD COLUMN IF NOT EXISTS guest_access_hash TEXT;
    ALTER TABLE keke_ride_requests ADD COLUMN IF NOT EXISTS counter_kobo INTEGER;
    ALTER TABLE keke_ride_requests ADD COLUMN IF NOT EXISTS declined_by UUID;
    CREATE TABLE IF NOT EXISTS keke_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      ride_id UUID NOT NULL REFERENCES keke_ride_requests(id) ON DELETE CASCADE,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 2000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS keke_messages_idx ON keke_messages(ride_id,created_at);
    CREATE INDEX IF NOT EXISTS keke_requests_rider_idx ON keke_ride_requests(rider_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS keke_requests_driver_idx ON keke_ride_requests(driver_id,status,created_at DESC);
  `);
}

const hashToken = token => createHash("sha256").update(token).digest("hex");
const matchesGuestToken = (token, storedHash) => {
  if (typeof token !== "string" || !token || typeof storedHash !== "string" || !storedHash) return false;
  const a=Buffer.from(hashToken(token),"hex"), b=Buffer.from(storedHash,"hex");
  return a.length===b.length && timingSafeEqual(a,b);
};
const toFare = v => { const k=Math.round(Number(v)*100); return Number.isSafeInteger(k)&&k>=10000&&k<=5000000?k:null; };
const isId = v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const validCoords = (lat,lng) => Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && Math.abs(Number(lat))<=90 && Math.abs(Number(lng))<=180;

export function installMobilityRoutes(app,{pool,auth,admin,safe}) {
  // A ticket is issued only for a paid, confirmed transport booking.
  app.get("/api/bookings/:id/ticket",auth,async(req,res)=>{
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const b=await client.query("SELECT id,service_type,payment_status,booking_status,quantity,amount_kobo,created_at FROM bookings WHERE id=$1 AND user_id=$2 FOR UPDATE",[req.params.id,req.user.id]);
      if(!b.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({error:"Booking not found."}); }
      const booking=b.rows[0];
      if(booking.service_type!=="transport"||booking.payment_status!=="paid"||booking.booking_status!=="confirmed") { await client.query("ROLLBACK"); return res.status(409).json({error:"A ticket is available only after a transport booking is paid and confirmed."}); }
      let t=await client.query("SELECT id,status,issued_at,used_at FROM ride_tickets WHERE booking_id=$1 FOR UPDATE",[booking.id]);
      let qrPayload=null;
      if(!t.rowCount) {
        const token=randomBytes(32).toString("base64url");
        t=await client.query("INSERT INTO ride_tickets(booking_id,token) VALUES($1,$2) RETURNING id,status,issued_at,used_at",[booking.id,hashToken(token)]);
        qrPayload="USC-TICKET:"+token;
      } else if(t.rows[0].status==="active") {
        const token=randomBytes(32).toString("base64url");
        t=await client.query("UPDATE ride_tickets SET token=$1,issued_at=now() WHERE booking_id=$2 RETURNING id,status,issued_at,used_at",[hashToken(token),booking.id]);
        qrPayload="USC-TICKET:"+token;
      }
      await client.query("COMMIT");
      res.json({ticket:{...t.rows[0],bookingId:booking.id,quantity:booking.quantity,amount_kobo:booking.amount_kobo},qrPayload});
    } catch(e) { await client.query("ROLLBACK"); console.error("Ticket issue failed",e); res.status(500).json({error:"Unable to load this ticket."}); }
    finally { client.release(); }
  });

  app.post("/api/admin/tickets/verify",auth,admin,async(req,res)=>{
    const token=safe(req.body.token,200).replace(/^USC-TICKET:/,"");
    if(!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({error:"Scan or enter a valid UNILORIN Student Connect ticket."});
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const r=await client.query(`SELECT t.id,t.status,t.booking_id,b.quantity,b.amount_kobo,b.created_at,u.full_name,u.email,p.name AS provider_name
        FROM ride_tickets t JOIN bookings b ON b.id=t.booking_id JOIN users u ON u.id=b.user_id
        JOIN providers p ON p.id=b.provider_id WHERE t.token=$1 AND b.service_type='transport' AND b.payment_status='paid' AND b.booking_status='confirmed' FOR UPDATE OF t`,[hashToken(token)]);
      if(!r.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({valid:false,error:"Ticket not found. Do not allow boarding."}); }
      const t=r.rows[0];
      if(t.status!=="active") { await client.query("ROLLBACK"); return res.status(409).json({valid:false,status:t.status,error:t.status==="used"?"This ticket has already been used.":"This ticket is no longer valid."}); }
      await client.query("UPDATE ride_tickets SET status='used',used_at=now(),verified_by=$1 WHERE id=$2",[req.user.id,t.id]);
      await client.query("COMMIT");
      res.json({valid:true,message:"Ticket verified. Boarding can proceed.",ticket:{bookingId:t.booking_id,passenger:t.full_name,email:t.email,provider:t.provider_name,passengers:t.quantity,amount_kobo:t.amount_kobo}});
    } catch(e) { await client.query("ROLLBACK"); console.error("Ticket verification failed",e); res.status(500).json({error:"Ticket verification is temporarily unavailable."}); }
    finally { client.release(); }
  });

  app.post("/api/driver/tickets/verify",auth,async(req,res)=>{
    const token=safe(req.body.token,200).replace(/^USC-TICKET:/,"");
    if(!/^[A-Za-z0-9_-]{40,60}$/.test(token))return res.status(400).json({error:"Enter a valid ticket code."});
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const r=await client.query(`SELECT t.id,t.status,t.booking_id,b.provider_id,b.quantity,u.full_name,p.name AS provider_name
        FROM ride_tickets t JOIN bookings b ON b.id=t.booking_id JOIN users u ON u.id=b.user_id
        JOIN providers p ON p.id=b.provider_id WHERE t.token=$1 AND b.service_type='transport' AND b.payment_status='paid' AND b.booking_status='confirmed' FOR UPDATE OF t`,[hashToken(token)]);
      if(!r.rowCount||!await pool.query("SELECT 1 FROM providers WHERE id=$1 AND user_id=$2 AND provider_type='transport' AND approved=true",[r.rows[0]?.provider_id,req.user.id]).then(x=>x.rowCount)){
        await client.query("ROLLBACK");return res.status(404).json({error:"Ticket not found or it belongs to another transport provider."});
      }
      const t=r.rows[0];if(t.status!=="active"){await client.query("ROLLBACK");return res.status(409).json({error:t.status==="used"?"Ticket already used.":"Ticket is no longer valid."})}
      await client.query("UPDATE ride_tickets SET status='used',used_at=now(),verified_by=$1 WHERE id=$2",[req.user.id,t.id]);
      await client.query("COMMIT");res.json({valid:true,message:"Ticket verified. Boarding can proceed.",ticket:{passenger:t.full_name,provider:t.provider_name,passengers:t.quantity}});
    }catch(e){await client.query("ROLLBACK");console.error("Driver ticket verification failed",e);res.status(500).json({error:"Ticket verification failed."})}
    finally{client.release()}
  });

  // Student ride-pooling board. Joining and capacity changes are serialized in PostgreSQL.
  app.get("/api/ride-pools",auth,async(req,res)=>{
    const q=safe(req.query.q,100);
    const r=await pool.query(`SELECT p.id,p.origin,p.destination,p.departure_at,p.seats_total,p.seats_available,p.estimated_cost_kobo,p.note,p.status,p.created_at,
      u.full_name AS organiser,(p.owner_id=$2) AS is_owner,
      COALESCE((SELECT sum(m.seats)::int FROM ride_pool_members m WHERE m.pool_id=p.id),0) AS seats_joined,
      EXISTS(SELECT 1 FROM ride_pool_members m WHERE m.pool_id=p.id AND m.user_id=$2) AS joined
      FROM ride_pools p JOIN users u ON u.id=p.owner_id
      WHERE p.status IN ('open','full') AND p.departure_at>now()
      AND ($1='' OR p.origin ILIKE '%'||$1||'%' OR p.destination ILIKE '%'||$1||'%')
      ORDER BY p.departure_at LIMIT 100`,[q,req.user.id]);
    res.json({pools:r.rows});
  });
  app.post("/api/ride-pools",auth,async(req,res)=>{
    const origin=safe(req.body.origin,140),destination=safe(req.body.destination,140),departure=new Date(req.body.departureAt),seats=Math.floor(Number(req.body.seats)),note=safe(req.body.note,500),rawCost=req.body.estimatedCostNaira;
    const cost=rawCost===undefined||rawCost===null||rawCost===""?null:Math.round(Number(rawCost)*100);
    if(!origin||!destination||origin.toLowerCase()===destination.toLowerCase()||!Number.isFinite(departure.getTime())||departure<=new Date()||!Number.isInteger(seats)||seats<2||seats>8||(cost!==null&&(!Number.isSafeInteger(cost)||cost<10000||cost>50000000))) return res.status(400).json({error:"Enter different pickup and destination points, a future departure, 2–8 seats, and a valid optional fare estimate between ₦100 and ₦500,000."});
    const r=await pool.query("INSERT INTO ride_pools(owner_id,origin,destination,departure_at,seats_total,seats_available,estimated_cost_kobo,note) VALUES($1,$2,$3,$4,$5,$5-1,$6,$7) RETURNING *",[req.user.id,origin,destination,departure,seats,cost,note]);
    await pool.query("INSERT INTO ride_pool_members(pool_id,user_id,seats) VALUES($1,$2,1)",[r.rows[0].id,req.user.id]);
    res.status(201).json({pool:r.rows[0],message:"Your ride pool has been published."});
  });
  app.post("/api/ride-pools/:id/join",auth,async(req,res)=>{
    const seats=Math.floor(Number(req.body.seats)||1);
    if(!Number.isInteger(seats)||seats<1||seats>4) return res.status(400).json({error:"Choose 1–4 seats."});
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const p=await client.query("SELECT * FROM ride_pools WHERE id=$1 FOR UPDATE",[req.params.id]);
      if(!p.rowCount||p.rows[0].status!=="open"||p.rows[0].departure_at<=new Date()) throw Object.assign(new Error("This ride pool is no longer open."),{status:409});
      if(p.rows[0].owner_id===req.user.id) throw Object.assign(new Error("You organised this pool and are already included."),{status:409});
      const existing=await client.query("SELECT 1 FROM ride_pool_members WHERE pool_id=$1 AND user_id=$2",[req.params.id,req.user.id]);
      if(existing.rowCount) throw Object.assign(new Error("You have already joined this pool."),{status:409});
      if(p.rows[0].seats_available<seats) throw Object.assign(new Error("Not enough seats remain in this pool."),{status:409});
      await client.query("INSERT INTO ride_pool_members(pool_id,user_id,seats) VALUES($1,$2,$3)",[req.params.id,req.user.id,seats]);
      const remaining=p.rows[0].seats_available-seats;
      const updated=await client.query("UPDATE ride_pools SET seats_available=$1,status=$2 WHERE id=$3 RETURNING *",[remaining,remaining===0?"full":"open",req.params.id]);
      await client.query("COMMIT");
      res.json({pool:updated.rows[0],message:"You joined the ride pool."});
    } catch(e) { await client.query("ROLLBACK"); res.status(e.status||500).json({error:e.status?e.message:"Unable to join this ride pool. You may already be a member."}); }
    finally { client.release(); }
  });
  app.delete("/api/ride-pools/:id/leave",auth,async(req,res)=>{
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const p=await client.query("SELECT * FROM ride_pools WHERE id=$1 FOR UPDATE",[req.params.id]);
      if(!p.rowCount||p.rows[0].status==="closed"||p.rows[0].status==="departed") throw Object.assign(new Error("This pool can no longer be changed."),{status:409});
      if(p.rows[0].owner_id===req.user.id) throw Object.assign(new Error("The organiser cannot leave their own pool. Close it instead."),{status:409});
      const m=await client.query("DELETE FROM ride_pool_members WHERE pool_id=$1 AND user_id=$2 RETURNING seats",[req.params.id,req.user.id]);
      if(!m.rowCount) throw Object.assign(new Error("You are not a member of this pool."),{status:404});
      const remaining=Math.min(p.rows[0].seats_total,p.rows[0].seats_available+m.rows[0].seats);
      const updated=await client.query("UPDATE ride_pools SET seats_available=$1,status='open' WHERE id=$2 RETURNING *",[remaining,req.params.id]);
      await client.query("COMMIT"); res.json({pool:updated.rows[0],message:"You left the ride pool."});
    } catch(e) { await client.query("ROLLBACK"); res.status(e.status||500).json({error:e.status?e.message:"Unable to leave this pool."}); }
    finally { client.release(); }
  });
  app.patch("/api/ride-pools/:id/close",auth,async(req,res)=>{
    const r=await pool.query("UPDATE ride_pools SET status='closed' WHERE id=$1 AND owner_id=$2 AND status IN ('open','full') RETURNING id,status",[req.params.id,req.user.id]);
    if(!r.rowCount)return res.status(404).json({error:"Open pool not found or you are not its organiser."});
    res.json({pool:r.rows[0],message:"Ride pool closed."});
  });

  // Real group chat for pool members. Only the organiser and joined students can read or post.
  app.get("/api/ride-pools/:id/messages",auth,async(req,res)=>{
    const member=await pool.query("SELECT 1 FROM ride_pools p JOIN ride_pool_members m ON m.pool_id=p.id WHERE p.id=$1 AND m.user_id=$2",[req.params.id,req.user.id]);
    if(!member.rowCount)return res.status(403).json({error:"Join this ride pool before opening its group chat."});
    const [poolInfo,messages]=await Promise.all([
      pool.query("SELECT p.id,p.origin,p.destination,p.departure_at,p.status,p.seats_total,p.seats_available,u.full_name AS organiser FROM ride_pools p JOIN users u ON u.id=p.owner_id WHERE p.id=$1",[req.params.id]),
      pool.query("SELECT m.id,m.sender_id,m.message,m.created_at,u.full_name AS sender_name,(m.sender_id=$2) AS is_mine FROM ride_pool_messages m JOIN users u ON u.id=m.sender_id WHERE m.pool_id=$1 ORDER BY m.created_at ASC LIMIT 300",[req.params.id,req.user.id])
    ]);
    if(!poolInfo.rowCount)return res.status(404).json({error:"Ride pool not found."});
    res.json({pool:poolInfo.rows[0],messages:messages.rows});
  });
  app.post("/api/ride-pools/:id/messages",auth,async(req,res)=>{
    const message=safe(req.body.message,2000);
    if(!message)return res.status(400).json({error:"Write a message first."});
    const p=await pool.query("SELECT p.status FROM ride_pools p JOIN ride_pool_members m ON m.pool_id=p.id WHERE p.id=$1 AND m.user_id=$2",[req.params.id,req.user.id]);
    if(!p.rowCount)return res.status(403).json({error:"Only ride pool members can send messages."});
    if(["closed","departed"].includes(p.rows[0].status))return res.status(409).json({error:"This ride pool is closed for new messages."});
    const r=await pool.query("INSERT INTO ride_pool_messages(pool_id,sender_id,message) VALUES($1,$2,$3) RETURNING id,sender_id,message,created_at",[req.params.id,req.user.id,message]);
    const user=await pool.query("SELECT full_name FROM users WHERE id=$1",[req.user.id]);
    res.status(201).json({message:{...r.rows[0],sender_name:user.rows[0]?.full_name||"Student",is_mine:true}});
  });

  // Keke dispatch. A driver must be an admin-linked provider account and send fresh GPS heartbeats.
  app.post("/api/keke/driver/status",auth,async(req,res)=>{
    const online=req.body.online===true,lat=req.body.latitude===undefined?null:Number(req.body.latitude),lng=req.body.longitude===undefined?null:Number(req.body.longitude);
    if(online&&!validCoords(lat,lng))return res.status(400).json({error:"A valid GPS location is required to go online."});
    const r=await pool.query(`INSERT INTO keke_driver_status(provider_id,user_id,is_online,latitude,longitude,last_seen,updated_at)
      SELECT p.id,p.user_id,$2,$3,$4,now(),now() FROM providers p
      WHERE p.user_id=$1 AND p.provider_type='transport' AND p.approved=true
      
      ON CONFLICT(provider_id) DO UPDATE SET user_id=EXCLUDED.user_id,is_online=EXCLUDED.is_online,latitude=EXCLUDED.latitude,longitude=EXCLUDED.longitude,last_seen=now(),updated_at=now()
      RETURNING provider_id,is_online,latitude,longitude,last_seen`,[req.user.id,online,lat,lng]);
    if(!r.rowCount)return res.status(403).json({error:"Your account is not linked to an approved Keke provider with an active Keke service. Ask the platform administrator to set it up."});
    res.json({driver:r.rows[0],message:online?"You are online and can receive nearby ride requests.":"You are offline."});
  });
  app.get("/api/keke/driver/status",auth,async(req,res)=>{const r=await pool.query("SELECT COALESCE(s.is_online,false) AS is_online,s.last_seen FROM providers p LEFT JOIN keke_driver_status s ON s.provider_id=p.id WHERE p.user_id=$1 AND p.provider_type='transport' AND p.approved=true LIMIT 1",[req.user.id]);res.json({driver:r.rows[0]||null})});
  app.get("/api/keke/driver/requests",auth,async(req,res)=>{
    const r=await pool.query(`SELECT r.id,r.pickup_label,r.pickup_lat,r.pickup_lng,r.destination_label,r.destination_lat,r.destination_lng,r.status,r.created_at,r.fare_estimate_kobo,r.counter_kobo,COALESCE(r.rider_name,u.full_name,'Guest passenger') AS rider_name,CASE WHEN r.status<>'offered' THEN COALESCE(NULLIF(r.rider_phone,''),u.phone) END AS rider_phone
      FROM keke_ride_requests r LEFT JOIN users u ON u.id=r.rider_id
      WHERE r.driver_id=$1 AND r.status IN ('offered','accepted','arrived','in_progress')
      ORDER BY r.created_at DESC LIMIT 30`,[req.user.id]);
    res.json({requests:r.rows});
  });
  app.post("/api/keke/driver/location",auth,async(req,res)=>{
    if(!validCoords(req.body.latitude,req.body.longitude))return res.status(400).json({error:"Provide valid GPS coordinates."});
    const r=await pool.query("UPDATE keke_driver_status SET latitude=$1,longitude=$2,last_seen=now(),updated_at=now() WHERE user_id=$3 AND is_online=true RETURNING provider_id,last_seen",[Number(req.body.latitude),Number(req.body.longitude),req.user.id]);
    if(!r.rowCount)return res.status(403).json({error:"You are not an online registered Keke driver."});
    res.json({driver:r.rows[0]});
  });
  app.patch("/api/keke/driver/rides/:id",auth,async(req,res)=>{
    const next=safe(req.body.status,20);
    if(!["accepted","arrived","in_progress","completed"].includes(next))return res.status(400).json({error:"Choose a valid ride status."});
    const allowed={accepted:["offered"],arrived:["accepted"],in_progress:["arrived"],completed:["in_progress"]};
    const r=await pool.query("UPDATE keke_ride_requests SET status=$1,updated_at=now() WHERE id=$2 AND driver_id=$3 AND status=ANY($4::text[]) RETURNING id,status",[next,req.params.id,req.user.id,allowed[next]]);
    if(!r.rowCount)return res.status(409).json({error:"Ride not found or its status has changed."});
    if(next==="completed")await pool.query("UPDATE keke_driver_status SET is_online=true WHERE user_id=$1",[req.user.id]);
    res.json({ride:r.rows[0],message:"Ride status updated."});
  });

  // Guest Keke requests use a per-ride random access token, never a student account.
  app.post("/api/keke/guest/rides",async(req,res)=>{
    const b=req.body||{},name=safe(b.riderName,100),phone=safe(b.riderPhone,30);
    const pickup=safe(b.pickupLabel,180),destination=safe(b.destinationLabel,180);
    const cleanPhone=phone.replace(/[\s().-]/g,"");
    if(name.length<2||!/^\+?[0-9]{7,15}$/.test(cleanPhone))return res.status(400).json({error:"Enter your name and a valid phone number."});
    if(!pickup||!destination||!validCoords(b.pickupLat,b.pickupLng)||!validCoords(b.destinationLat,b.destinationLng))return res.status(400).json({error:"Set a pickup and destination with valid map coordinates."});
    const accessToken=randomBytes(32).toString("base64url"),accessHash=hashToken(accessToken),client=await pool.connect();
    try{
      await client.query("BEGIN");
      const d=await client.query("SELECT s.provider_id,s.user_id,(6371*acos(LEAST(1,GREATEST(-1,cos(radians($1))*cos(radians(s.latitude))*cos(radians(s.longitude)-radians($2))+sin(radians($1))*sin(radians(s.latitude)))))) AS distance_km FROM keke_driver_status s JOIN providers p ON p.id=s.provider_id WHERE s.is_online=true AND s.last_seen>now()-interval '90 seconds' AND p.approved=true AND NOT EXISTS(SELECT 1 FROM keke_ride_requests rr WHERE rr.driver_id=s.user_id AND rr.status IN ('offered','accepted','arrived','in_progress')) ORDER BY distance_km LIMIT 1 FOR UPDATE OF s SKIP LOCKED",[Number(b.pickupLat),Number(b.pickupLng)]);
      const ride=await client.query("INSERT INTO keke_ride_requests(rider_id,rider_name,rider_phone,guest_access_hash,provider_id,driver_id,pickup_label,pickup_lat,pickup_lng,destination_label,destination_lat,destination_lng,status) VALUES(NULL,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,pickup_label,destination_label,status,created_at,updated_at",[name,cleanPhone,accessHash,d.rows[0]?.provider_id||null,d.rows[0]?.user_id||null,pickup,Number(b.pickupLat),Number(b.pickupLng),destination,Number(b.destinationLat),Number(b.destinationLng),d.rowCount?"offered":"searching"]);
      await client.query("COMMIT");
      res.status(201).json({ride:ride.rows[0],accessToken,message:d.rowCount?"A nearby registered driver has been notified. Waiting for acceptance.":"No verified Keke driver is online nearby yet. Your request is saved, but no driver has been assigned."});
    }catch(e){await client.query("ROLLBACK");console.error("Guest Keke dispatch failed",e);res.status(500).json({error:"Unable to send this ride request."})}
    finally{client.release()}
  });
  app.get("/api/keke/guest/rides/:id",async(req,res)=>{
    const token=req.get("x-ride-access-token")||"";
    const r=await pool.query("SELECT x.id,x.pickup_label,x.destination_label,x.status,x.created_at,x.updated_at,x.guest_access_hash,u.full_name AS driver_name,s.latitude AS driver_latitude,s.longitude AS driver_longitude,s.last_seen AS driver_last_seen FROM keke_ride_requests x LEFT JOIN users u ON u.id=x.driver_id LEFT JOIN keke_driver_status s ON s.provider_id=x.provider_id WHERE x.id=$1 AND x.rider_id IS NULL",[req.params.id]);
    if(!r.rowCount||!matchesGuestToken(token,r.rows[0].guest_access_hash))return res.status(404).json({error:"Ride request not found or access has expired."});
    const x=r.rows[0];res.json({ride:{id:x.id,pickup_label:x.pickup_label,destination_label:x.destination_label,status:x.status,created_at:x.created_at,updated_at:x.updated_at,driver_name:x.driver_name,driver_latitude:x.driver_latitude,driver_longitude:x.driver_longitude,driver_last_seen:x.driver_last_seen}});
  });
  app.post("/api/keke/guest/rides/:id/retry",async(req,res)=>{
    const token=req.get("x-ride-access-token")||"",client=await pool.connect();
    try{
      await client.query("BEGIN");
      const ride=await client.query("SELECT * FROM keke_ride_requests WHERE id=$1 AND rider_id IS NULL FOR UPDATE",[req.params.id]);
      if(!ride.rowCount||!matchesGuestToken(token,ride.rows[0].guest_access_hash)){await client.query("ROLLBACK");return res.status(404).json({error:"Ride request not found or access has expired."})}
      const b=ride.rows[0];
      if(!(b.status==="searching"||(b.status==="offered"&&Date.now()-new Date(b.updated_at).getTime()>30000))){await client.query("ROLLBACK");return res.status(409).json({error:"This ride is not ready for another driver match."})}
      const previousDriver=b.driver_id;
      if(b.status==="offered")await client.query("UPDATE keke_ride_requests SET status='searching',provider_id=NULL,driver_id=NULL WHERE id=$1",[b.id]);
      const d=await client.query("SELECT s.provider_id,s.user_id,(6371*acos(LEAST(1,GREATEST(-1,cos(radians($1))*cos(radians(s.latitude))*cos(radians(s.longitude)-radians($2))+sin(radians($1))*sin(radians(s.latitude)))))) AS distance_km FROM keke_driver_status s JOIN providers p ON p.id=s.provider_id WHERE s.is_online=true AND s.last_seen>now()-interval '90 seconds' AND p.approved=true AND NOT EXISTS(SELECT 1 FROM keke_ride_requests rr WHERE rr.driver_id=s.user_id AND rr.status IN ('offered','accepted','arrived','in_progress')) AND ($3::uuid IS NULL OR s.user_id<>$3::uuid) ORDER BY distance_km LIMIT 1 FOR UPDATE OF s SKIP LOCKED",[b.pickup_lat,b.pickup_lng,previousDriver]);
      if(!d.rowCount){await client.query("COMMIT");return res.json({ride:{id:b.id,status:"searching"},message:"Still waiting for a nearby verified driver."})}
      const updated=await client.query("UPDATE keke_ride_requests SET provider_id=$1,driver_id=$2,status='offered',updated_at=now() WHERE id=$3 RETURNING id,status",[d.rows[0].provider_id,d.rows[0].user_id,b.id]);
      await client.query("COMMIT");res.json({ride:updated.rows[0],message:"A nearby registered driver has been notified."});
    }catch(e){await client.query("ROLLBACK");console.error("Guest Keke retry failed",e);res.status(500).json({error:"Unable to retry driver matching."})}
    finally{client.release()}
  });
  app.post("/api/keke/guest/rides/:id/cancel",async(req,res)=>{
    const token=req.get("x-ride-access-token")||"",client=await pool.connect();
    try{
      await client.query("BEGIN");
      const ride=await client.query("SELECT id,status,guest_access_hash FROM keke_ride_requests WHERE id=$1 AND rider_id IS NULL FOR UPDATE",[req.params.id]);
      if(!ride.rowCount||!matchesGuestToken(token,ride.rows[0].guest_access_hash)){await client.query("ROLLBACK");return res.status(404).json({error:"Ride request not found or access has expired."})}
      if(!["searching","offered","accepted"].includes(ride.rows[0].status)){await client.query("ROLLBACK");return res.status(409).json({error:"This ride can no longer be cancelled."})}
      const updated=await client.query("UPDATE keke_ride_requests SET status='cancelled',updated_at=now() WHERE id=$1 RETURNING id,status",[req.params.id]);
      await client.query("COMMIT");res.json({ride:updated.rows[0],message:"Ride request cancelled."});
    }catch(e){await client.query("ROLLBACK");console.error("Guest Keke cancellation failed",e);res.status(500).json({error:"Unable to cancel this ride request."})}
    finally{client.release()}
  });

  app.post("/api/keke/rides",auth,async(req,res)=>{
    const b=req.body,pickup=safe(b.pickupLabel,180),destination=safe(b.destinationLabel,180);
    if(!pickup||!destination||!validCoords(b.pickupLat,b.pickupLng)||!validCoords(b.destinationLat,b.destinationLng))return res.status(400).json({error:"Set a pickup and destination with valid map coordinates."});
    const fare=toFare(b.fareNaira);
    if(!fare)return res.status(400).json({error:"Offer a fare between ₦100 and ₦50,000."});
    const client=await pool.connect();
    try {
      await client.query("BEGIN");
      const d=await client.query(`SELECT s.provider_id,s.user_id,s.latitude,s.longitude,
        (6371*acos(LEAST(1,GREATEST(-1,cos(radians($1))*cos(radians(s.latitude))*cos(radians(s.longitude)-radians($2))+sin(radians($1))*sin(radians(s.latitude)))))) AS distance_km
        FROM keke_driver_status s JOIN providers p ON p.id=s.provider_id
        WHERE s.is_online=true AND s.last_seen>now()-interval '90 seconds' AND p.approved=true
        AND NOT EXISTS(SELECT 1 FROM keke_ride_requests rr WHERE rr.driver_id=s.user_id AND rr.status IN ('offered','accepted','arrived','in_progress'))
        ORDER BY distance_km LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,[Number(b.pickupLat),Number(b.pickupLng)]);
      const ride=await client.query(`INSERT INTO keke_ride_requests(rider_id,provider_id,driver_id,pickup_label,pickup_lat,pickup_lng,destination_label,destination_lat,destination_lng,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,[req.user.id,d.rows[0]?.provider_id||null,d.rows[0]?.user_id||null,pickup,Number(b.pickupLat),Number(b.pickupLng),destination,Number(b.destinationLat),Number(b.destinationLng),d.rowCount?"offered":"searching"]);
      await client.query("UPDATE keke_ride_requests SET fare_estimate_kobo=$1 WHERE id=$2",[fare,ride.rows[0].id]);ride.rows[0].fare_estimate_kobo=fare;
      await client.query("COMMIT");
      res.status(201).json({ride:ride.rows[0],message:d.rowCount?"A nearby registered driver has been notified. Waiting for acceptance.":"No verified Keke driver is online nearby yet. Your request is saved, but no driver has been assigned."});
    } catch(e) { await client.query("ROLLBACK"); console.error("Keke dispatch failed",e); res.status(500).json({error:"Unable to send this ride request."}); }
    finally { client.release(); }
  });
  // inDrive-style fare agreement, decline, and rider/driver messages.
  app.get("/api/keke/active",auth,async(req,res)=>{const r=await pool.query("SELECT id,status,pickup_label,destination_label,fare_estimate_kobo,counter_kobo,created_at,updated_at FROM keke_ride_requests WHERE rider_id=$1 AND status IN ('searching','offered','accepted','arrived','in_progress') AND updated_at>now()-interval '6 hours' ORDER BY created_at DESC LIMIT 1",[req.user.id]);res.json({ride:r.rows[0]||null})});
  app.post("/api/keke/rides/:id/fare",auth,async(req,res)=>{const fare=toFare(req.body.fareNaira);if(!fare||!isId(req.params.id))return res.status(400).json({error:"Offer a fare between ₦100 and ₦50,000."});const r=await pool.query("UPDATE keke_ride_requests SET fare_estimate_kobo=$1,counter_kobo=NULL WHERE id=$2 AND rider_id=$3 AND status IN ('searching','offered') RETURNING id",[fare,req.params.id,req.user.id]);if(!r.rowCount)return res.status(409).json({error:"The fare can no longer be changed."});res.json({ok:true})});
  app.post("/api/keke/rides/:id/accept-fare",auth,async(req,res)=>{if(!isId(req.params.id))return res.status(404).json({error:"Ride not found."});const r=await pool.query("UPDATE keke_ride_requests SET fare_estimate_kobo=counter_kobo,counter_kobo=NULL,status='accepted',updated_at=now() WHERE id=$1 AND rider_id=$2 AND status='offered' AND counter_kobo IS NOT NULL RETURNING id,status",[req.params.id,req.user.id]);if(!r.rowCount)return res.status(409).json({error:"That price is no longer available."});res.json({ride:r.rows[0]})});
  app.post("/api/keke/driver/rides/:id/counter",auth,async(req,res)=>{const fare=toFare(req.body.fareNaira);if(!fare||!isId(req.params.id))return res.status(400).json({error:"Enter a price between ₦100 and ₦50,000."});const r=await pool.query("UPDATE keke_ride_requests SET counter_kobo=$1,updated_at=now() WHERE id=$2 AND driver_id=$3 AND status='offered' RETURNING id",[fare,req.params.id,req.user.id]);if(!r.rowCount)return res.status(409).json({error:"This request is no longer waiting for you."});res.json({ok:true})});
  app.post("/api/keke/driver/rides/:id/decline",auth,async(req,res)=>{if(!isId(req.params.id))return res.status(404).json({error:"Ride not found."});const r=await pool.query("UPDATE keke_ride_requests SET status='searching',declined_by=driver_id,driver_id=NULL,provider_id=NULL,counter_kobo=NULL,updated_at=now() WHERE id=$1 AND driver_id=$2 AND status='offered' RETURNING id",[req.params.id,req.user.id]);if(!r.rowCount)return res.status(409).json({error:"This request is no longer waiting for you."});res.json({ok:true})});
  const rideFor=async(rideId,userId)=>isId(rideId)?(await pool.query("SELECT status FROM keke_ride_requests WHERE id=$1 AND (rider_id=$2 OR driver_id=$2)",[rideId,userId])).rows[0]:null;
  app.get("/api/keke/rides/:id/messages",auth,async(req,res)=>{const ride=await rideFor(req.params.id,req.user.id);if(!ride||!["accepted","arrived","in_progress","completed"].includes(ride.status))return res.status(403).json({error:"Messages open after a driver accepts the ride."});const r=await pool.query("SELECT id,message,created_at,(sender_id=$2) AS is_mine FROM keke_messages WHERE ride_id=$1 ORDER BY created_at LIMIT 300",[req.params.id,req.user.id]);res.json({messages:r.rows})});
  app.post("/api/keke/rides/:id/messages",auth,async(req,res)=>{const message=safe(req.body.message,2000),ride=await rideFor(req.params.id,req.user.id);if(!ride||!["accepted","arrived","in_progress"].includes(ride.status))return res.status(403).json({error:"You can only message during an active ride."});if(!message)return res.status(400).json({error:"Write a message first."});await pool.query("INSERT INTO keke_messages(ride_id,sender_id,message) VALUES($1,$2,$3)",[req.params.id,req.user.id,message]);res.status(201).json({ok:true})});
  app.get("/api/keke/rides/:id",auth,async(req,res)=>{
    const r=await pool.query(`SELECT x.id,x.rider_id,x.pickup_label,x.destination_label,x.status,x.created_at,x.updated_at,x.fare_estimate_kobo,x.counter_kobo,
      CASE WHEN x.status IN ('accepted','arrived','in_progress') THEN COALESCE(NULLIF(u.phone,''),p.phone) END AS driver_phone,
      u.full_name AS driver_name,s.latitude AS driver_latitude,s.longitude AS driver_longitude,s.last_seen AS driver_last_seen
      FROM keke_ride_requests x LEFT JOIN users u ON u.id=x.driver_id
      LEFT JOIN keke_driver_status s ON s.provider_id=x.provider_id
      LEFT JOIN providers p ON p.id=x.provider_id
      WHERE x.id=$1 AND x.rider_id=$2`,[req.params.id,req.user.id]);
    if(!r.rowCount)return res.status(404).json({error:"Ride request not found."});
    const x=r.rows[0];res.json({ride:{id:x.id,pickup_label:x.pickup_label,destination_label:x.destination_label,status:x.status,created_at:x.created_at,updated_at:x.updated_at,driver_name:x.driver_name,driver_latitude:x.driver_latitude,driver_longitude:x.driver_longitude,driver_last_seen:x.driver_last_seen,driver_phone:x.driver_phone,fare_estimate_kobo:x.fare_estimate_kobo,counter_kobo:x.counter_kobo}});
  });
  app.post("/api/keke/rides/:id/retry",auth,async(req,res)=>{
    const client=await pool.connect();
    try{
      await client.query("BEGIN");
      const ride=await client.query("SELECT * FROM keke_ride_requests WHERE id=$1 AND rider_id=$2 FOR UPDATE",[req.params.id,req.user.id]);
      if(!ride.rowCount||!(ride.rows[0].status==="searching"||(ride.rows[0].status==="offered"&&Date.now()-new Date(ride.rows[0].updated_at).getTime()>30000))){await client.query("ROLLBACK");return res.status(409).json({error:"This ride is not ready for another driver match."})}
      const b=ride.rows[0],previousDriver=b.driver_id||b.declined_by;
      if(b.status==="offered")await client.query("UPDATE keke_ride_requests SET status='searching',provider_id=NULL,driver_id=NULL,counter_kobo=NULL WHERE id=$1",[b.id]);
      const d=await client.query(`SELECT s.provider_id,s.user_id,
        (6371*acos(LEAST(1,GREATEST(-1,cos(radians($1))*cos(radians(s.latitude))*cos(radians(s.longitude)-radians($2))+sin(radians($1))*sin(radians(s.latitude)))))) AS distance_km
        FROM keke_driver_status s JOIN providers p ON p.id=s.provider_id
        WHERE s.is_online=true AND s.last_seen>now()-interval '90 seconds' AND p.approved=true
        AND NOT EXISTS(SELECT 1 FROM keke_ride_requests rr WHERE rr.driver_id=s.user_id AND rr.status IN ('offered','accepted','arrived','in_progress'))
        AND ($3::uuid IS NULL OR s.user_id<>$3::uuid)
        ORDER BY distance_km LIMIT 1 FOR UPDATE OF s SKIP LOCKED`,[b.pickup_lat,b.pickup_lng,previousDriver]);
      if(!d.rowCount){await client.query("COMMIT");return res.json({ride:{id:b.id,status:"searching"},message:"Still waiting for a nearby verified driver."})}
      const updated=await client.query("UPDATE keke_ride_requests SET provider_id=$1,driver_id=$2,status='offered',updated_at=now() WHERE id=$3 RETURNING id,status",[d.rows[0].provider_id,d.rows[0].user_id,b.id]);
      await client.query("COMMIT");res.json({ride:updated.rows[0],message:"A nearby registered driver has been notified."});
    }catch(e){await client.query("ROLLBACK");console.error("Keke retry failed",e);res.status(500).json({error:"Unable to retry driver matching."})}
    finally{client.release()}
  });
  app.get("/api/keke/rides/mine",auth,async(req,res)=>{
    const r=await pool.query("SELECT id,pickup_label,destination_label,status,created_at,updated_at FROM keke_ride_requests WHERE rider_id=$1 ORDER BY created_at DESC LIMIT 30",[req.user.id]);
    res.json({rides:r.rows});
  });
  app.post("/api/keke/rides/:id/cancel",auth,async(req,res)=>{
    const r=await pool.query("UPDATE keke_ride_requests SET status='cancelled',updated_at=now() WHERE id=$1 AND rider_id=$2 AND status IN ('searching','offered','accepted') RETURNING id,status",[req.params.id,req.user.id]);
    if(!r.rowCount)return res.status(409).json({error:"This ride can no longer be cancelled."});
    res.json({ride:r.rows[0],message:"Ride request cancelled."});
  });
  app.get("/api/admin/keke/rides",auth,admin,async(_req,res)=>{
    const r=await pool.query(`SELECT r.id,r.pickup_label,r.destination_label,r.status,r.created_at,COALESCE(r.rider_name,u.full_name,'Guest passenger') AS rider_name,r.rider_phone,d.full_name AS driver_name,p.name AS provider_name
      FROM keke_ride_requests r LEFT JOIN users u ON u.id=r.rider_id LEFT JOIN users d ON d.id=r.driver_id LEFT JOIN providers p ON p.id=r.provider_id
      ORDER BY r.created_at DESC LIMIT 200`);
    res.json({rides:r.rows});
  });
  app.get("/api/admin/ride-pools",auth,admin,async(_req,res)=>{
    const r=await pool.query("SELECT p.id,p.origin,p.destination,p.departure_at,p.seats_total,p.seats_available,p.status,u.full_name AS organiser FROM ride_pools p JOIN users u ON u.id=p.owner_id ORDER BY p.created_at DESC LIMIT 200");
    res.json({pools:r.rows});
  });
}
