import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";
import { initMobilitySchema, installMobilityRoutes } from "./mobility.js";
import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";

const app=express(),{Pool}=pg;
app.set("trust proxy",1);
const PORT=process.env.PORT||10000;
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.NODE_ENV==="production"?{rejectUnauthorized:false}:false});
const JWT_SECRET=process.env.JWT_SECRET;
if(!JWT_SECRET) throw new Error("JWT_SECRET is required");
app.use(helmet({crossOriginResourcePolicy:{policy:"cross-origin"}}));
app.use(cors({origin:process.env.CORS_ORIGIN?.split(",")||true}));
app.use(express.json({limit:"1mb",verify:(req,_res,buf)=>{req.rawBody=Buffer.from(buf)}}));
app.use("/api",rateLimit({windowMs:15*60*1000,limit:180,standardHeaders:true,legacyHeaders:false}));
app.use("/api/auth",rateLimit({windowMs:15*60*1000,limit:20,standardHeaders:true,legacyHeaders:false}));
const schema=`
CREATE TABLE IF NOT EXISTS users(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,full_name TEXT NOT NULL,faculty TEXT NOT NULL,department TEXT NOT NULL,level TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('student','admin')),created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS resources(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),course_code TEXT NOT NULL,title TEXT NOT NULL,level TEXT NOT NULL,resource_type TEXT NOT NULL,description TEXT DEFAULT '',file_url TEXT NOT NULL,source_label TEXT DEFAULT '',approved BOOLEAN NOT NULL DEFAULT false,uploaded_by UUID REFERENCES users(id),created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS announcements(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),title TEXT NOT NULL,body TEXT NOT NULL,source_url TEXT DEFAULT '',source_label TEXT DEFAULT '',published BOOLEAN NOT NULL DEFAULT false,created_by UUID REFERENCES users(id),created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tutor_logs(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID REFERENCES users(id),question TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS admin_password_resets(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,code_hash TEXT NOT NULL,expires_at TIMESTAMPTZ NOT NULL,used_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS admin_password_resets_user_idx ON admin_password_resets(user_id,created_at DESC);
CREATE TABLE IF NOT EXISTS opportunities(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 title TEXT NOT NULL,
 category TEXT NOT NULL CHECK(category IN ('Scholarship','Internship','Fellowship','Volunteering','Competition','Graduate programme','Other')),
 organisation TEXT NOT NULL,
 summary TEXT NOT NULL,
 eligibility TEXT NOT NULL DEFAULT '',
 deadline DATE,
 application_url TEXT NOT NULL,
 source_url TEXT NOT NULL,
 source_label TEXT NOT NULL DEFAULT '',
 published BOOLEAN NOT NULL DEFAULT false,
 last_verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 created_by UUID REFERENCES users(id),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS providers(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID REFERENCES users(id),name TEXT NOT NULL,provider_type TEXT NOT NULL CHECK(provider_type IN ('transport','hostel')),phone TEXT NOT NULL,approved BOOLEAN NOT NULL DEFAULT false,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS transport_trips(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),provider_id UUID NOT NULL REFERENCES providers(id),origin TEXT NOT NULL,destination TEXT NOT NULL,departure_at TIMESTAMPTZ NOT NULL,fare_kobo INTEGER NOT NULL CHECK(fare_kobo>0),capacity INTEGER NOT NULL CHECK(capacity>0),seats_remaining INTEGER NOT NULL CHECK(seats_remaining>=0),description TEXT DEFAULT '',active BOOLEAN NOT NULL DEFAULT false,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS hostel_rooms(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),provider_id UUID NOT NULL REFERENCES providers(id),hostel_name TEXT NOT NULL,address TEXT NOT NULL,room_type TEXT NOT NULL,price_kobo INTEGER NOT NULL CHECK(price_kobo>0),beds_available INTEGER NOT NULL CHECK(beds_available>=0),facilities TEXT DEFAULT '',description TEXT DEFAULT '',active BOOLEAN NOT NULL DEFAULT false,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS transport_delay_reports(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID NOT NULL REFERENCES users(id),route TEXT NOT NULL,details TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open',created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS admin_feature_requests(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),requested_by UUID REFERENCES users(id),request_text TEXT NOT NULL,feature_title TEXT NOT NULL,implementation_plan TEXT NOT NULL,acceptance_criteria TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','in_progress','completed','rejected')),created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS admin_feature_requests_created_idx ON admin_feature_requests(created_at DESC);
ALTER TABLE transport_trips ADD COLUMN IF NOT EXISTS transport_type TEXT NOT NULL DEFAULT 'bus';
ALTER TABLE hostel_rooms ADD COLUMN IF NOT EXISTS accommodation_type TEXT NOT NULL DEFAULT 'private';
ALTER TABLE hostel_rooms ADD COLUMN IF NOT EXISTS gender TEXT NOT NULL DEFAULT 'not_stated';
CREATE TABLE IF NOT EXISTS bookings(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID NOT NULL REFERENCES users(id),provider_id UUID NOT NULL REFERENCES providers(id),service_type TEXT NOT NULL CHECK(service_type IN ('transport','hostel')),trip_id UUID REFERENCES transport_trips(id),room_id UUID REFERENCES hostel_rooms(id),quantity INTEGER NOT NULL CHECK(quantity>0),amount_kobo INTEGER NOT NULL CHECK(amount_kobo>0),commission_bps INTEGER NOT NULL DEFAULT 500 CHECK(commission_bps BETWEEN 0 AND 3000),commission_kobo INTEGER NOT NULL CHECK(commission_kobo>=0),provider_due_kobo INTEGER NOT NULL CHECK(provider_due_kobo>=0),payment_status TEXT NOT NULL DEFAULT 'pending' CHECK(payment_status IN ('pending','paid','failed','refunded')),booking_status TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK(booking_status IN ('awaiting_payment','confirmed','cancelled','completed')),payment_reference TEXT UNIQUE,expires_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS guest_hostel_bookings(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), access_token UUID NOT NULL UNIQUE,
 room_id UUID NOT NULL REFERENCES hostel_rooms(id), provider_id UUID NOT NULL REFERENCES providers(id),
 full_name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL,
 check_in DATE NOT NULL, check_out DATE NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 5),
 amount_kobo INTEGER NOT NULL CHECK(amount_kobo>0), commission_kobo INTEGER NOT NULL CHECK(commission_kobo>=0),
 provider_due_kobo INTEGER NOT NULL CHECK(provider_due_kobo>=0),
 payment_status TEXT NOT NULL DEFAULT 'pending' CHECK(payment_status IN ('pending','paid','failed','refunded')),
 booking_status TEXT NOT NULL DEFAULT 'awaiting_payment' CHECK(booking_status IN ('awaiting_payment','confirmed','cancelled','completed')),
 payment_reference TEXT UNIQUE, expires_at TIMESTAMPTZ NOT NULL DEFAULT (now()+interval '15 minutes'),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_hostel_bookings_created_idx ON guest_hostel_bookings(created_at DESC);
CREATE INDEX IF NOT EXISTS trips_search_idx ON transport_trips(active,departure_at);
CREATE INDEX IF NOT EXISTS rooms_search_idx ON hostel_rooms(active,created_at DESC);
CREATE INDEX IF NOT EXISTS bookings_user_idx ON bookings(user_id,created_at DESC);

 CREATE TABLE IF NOT EXISTS wallets(user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,balance_kobo BIGINT NOT NULL DEFAULT 0 CHECK(balance_kobo>=0),created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS wallet_transactions(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID NOT NULL REFERENCES users(id),kind TEXT NOT NULL CHECK(kind IN ('credit','debit')),status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','posted','failed')),amount_kobo BIGINT NOT NULL CHECK(amount_kobo>0),reference TEXT UNIQUE NOT NULL,description TEXT NOT NULL DEFAULT '',booking_id UUID REFERENCES bookings(id),created_at TIMESTAMPTZ NOT NULL DEFAULT now(),posted_at TIMESTAMPTZ);
 CREATE INDEX IF NOT EXISTS wallet_transactions_user_idx ON wallet_transactions(user_id,created_at DESC);
 CREATE TABLE IF NOT EXISTS booking_messages(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,sender_id UUID NOT NULL REFERENCES users(id),message TEXT NOT NULL CHECK(length(message) BETWEEN 1 AND 2000),created_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE INDEX IF NOT EXISTS booking_messages_chat_idx ON booking_messages(booking_id,created_at);

CREATE INDEX IF NOT EXISTS opportunities_public_idx ON opportunities(published,deadline,created_at DESC);
CREATE TABLE IF NOT EXISTS feedback(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,category TEXT NOT NULL CHECK(category IN ('Welfare','Academic','Safety','Platform','Privacy','Other')),subject TEXT NOT NULL,message TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_review','resolved')),admin_reply TEXT NOT NULL DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS feedback_user_idx ON feedback(user_id,created_at DESC);
INSERT INTO app_settings(key,value) VALUES('admin_bootstrap_used','false') ON CONFLICT(key) DO NOTHING;
CREATE INDEX IF NOT EXISTS resources_search_idx ON resources(course_code,level,approved);
CREATE INDEX IF NOT EXISTS announcements_published_idx ON announcements(published,created_at DESC);
INSERT INTO resources(course_code,title,level,resource_type,description,file_url,source_label,approved)
SELECT 'FSS-COURSE-OUTLINE','Faculty of Social Sciences official course outline','All levels','Study guide','Official faculty course outline. Confirm current course registration, codes and credit units with your department and student portal.','https://css.socialsciences.unilorin.edu.ng/wp-content/uploads/sites/179/2026/10/FSS-COURSE-OUTLINE.pdf','University of Ilorin · Faculty of Social Sciences',true
WHERE NOT EXISTS (SELECT 1 FROM resources WHERE course_code='FSS-COURSE-OUTLINE' AND title='Faculty of Social Sciences official course outline');`;
await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
await pool.query(schema);
await initMobilitySchema(pool);
// Migration for databases created before user IDs had a database-side default.
await pool.query("ALTER TABLE users ALTER COLUMN id SET DEFAULT gen_random_uuid()");
const ADMIN_LOGIN_EMAIL=(process.env.ADMIN_LOGIN_EMAIL||"").trim().toLowerCase();
const ADMIN_LOGIN_PASSWORD=process.env.ADMIN_LOGIN_PASSWORD||"";
if(ADMIN_LOGIN_EMAIL&&ADMIN_LOGIN_PASSWORD){
 if(!ADMIN_LOGIN_EMAIL.includes("@")||ADMIN_LOGIN_PASSWORD.length<12) throw new Error("ADMIN_LOGIN_EMAIL must be valid and ADMIN_LOGIN_PASSWORD must be at least 12 characters");
 const adminHash=await bcrypt.hash(ADMIN_LOGIN_PASSWORD,12);
 await pool.query("INSERT INTO users(email,password_hash,full_name,faculty,department,level,role) VALUES($1,$2,$3,$4,$5,$6,'admin') ON CONFLICT(email) DO UPDATE SET password_hash=EXCLUDED.password_hash,role='admin'",[ADMIN_LOGIN_EMAIL,adminHash,"Platform Administrator","Platform Administration","Administration","Owner"]);
 console.log("Configured administrator account from protected environment variables.");
}
const cleanUser=u=>({id:u.id,email:u.email,fullName:u.full_name,faculty:u.faculty,department:u.department,level:u.level,role:u.role});
function auth(req,res,next){try{const h=req.headers.authorization||"";const token=h.startsWith("Bearer ")?h.slice(7):"";req.user=jwt.verify(token,JWT_SECRET);next()}catch{return res.status(401).json({error:"Please sign in to continue."})}}
function admin(req,res,next){if(req.user?.role!=="admin")return res.status(403).json({error:"Administrator access required."});next()}


async function releaseExpiredHolds(){
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const expired=await client.query("SELECT id,service_type,trip_id,room_id,quantity FROM bookings WHERE booking_status='awaiting_payment' AND expires_at IS NOT NULL AND expires_at<=now() ORDER BY expires_at LIMIT 50 FOR UPDATE SKIP LOCKED");
  for(const b of expired.rows){
   if(b.service_type==="transport"&&b.trip_id) await client.query("UPDATE transport_trips SET seats_remaining=LEAST(capacity,seats_remaining+$1) WHERE id=$2",[b.quantity,b.trip_id]);
   if(b.service_type==="hostel"&&b.room_id) await client.query("UPDATE hostel_rooms SET beds_available=beds_available+$1 WHERE id=$2",[b.quantity,b.room_id]);
   await client.query("UPDATE bookings SET booking_status='cancelled' WHERE id=$1 AND payment_status='pending'",[b.id]);
  }
  const guestExpired=await client.query("SELECT id,room_id,quantity FROM guest_hostel_bookings WHERE booking_status='awaiting_payment' AND expires_at<=now() ORDER BY expires_at LIMIT 50 FOR UPDATE SKIP LOCKED");
  for(const b of guestExpired.rows){await client.query("UPDATE hostel_rooms SET beds_available=beds_available+$1 WHERE id=$2",[b.quantity,b.room_id]);await client.query("UPDATE guest_hostel_bookings SET booking_status='cancelled' WHERE id=$1 AND payment_status='pending'",[b.id]);}
  await client.query("COMMIT");
 }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
}
async function settleFlutterwaveReference(reference,transactionId){
 const secret=process.env.Flutter_wave;
 if(!secret)throw new Error("Flutterwave is not configured.");
 const response=await fetch("https://api.flutterwave.com/v3/transactions/"+encodeURIComponent(transactionId)+"/verify",{headers:{Authorization:"Bearer "+secret}});
 const data=await response.json();
 if(!response.ok||data.status!=="success")throw new Error("Flutterwave verification failed.");
 const tx=data.data;
 if(tx.status!=="successful"||tx.currency!=="NGN"||tx.tx_ref!==reference)return {verified:false};
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const found=await client.query("SELECT * FROM bookings WHERE payment_reference=$1 FOR UPDATE",[reference]);
  if(!found.rowCount){await client.query("ROLLBACK");return {verified:false,error:"Booking not found."}}
  const b=found.rows[0];
  if(Math.round(Number(tx.amount)*100)!==Number(b.amount_kobo)){await client.query("ROLLBACK");return {verified:false,error:"Amount mismatch."}}
  if(b.payment_status==="paid"){await client.query("COMMIT");return {verified:true,bookingId:b.id,bookingStatus:b.booking_status}}
  if(b.booking_status!=="awaiting_payment"||(b.expires_at&&new Date(b.expires_at).getTime()<=Date.now())){
   if(b.booking_status==="awaiting_payment"){
    if(b.service_type==="transport"&&b.trip_id)await client.query("UPDATE transport_trips SET seats_remaining=LEAST(capacity,seats_remaining+$1) WHERE id=$2",[b.quantity,b.trip_id]);
    if(b.service_type==="hostel"&&b.room_id)await client.query("UPDATE hostel_rooms SET beds_available=beds_available+$1 WHERE id=$2",[b.quantity,b.room_id]);
   }
   await client.query("UPDATE bookings SET payment_status='paid',booking_status='cancelled' WHERE id=$1",[b.id]);
   await client.query("COMMIT");
   return {verified:true,bookingId:b.id,bookingStatus:"cancelled",refundRequired:true};
  }
  await client.query("UPDATE bookings SET payment_status='paid',booking_status='confirmed' WHERE id=$1",[b.id]);
  await client.query("COMMIT");
  return {verified:true,bookingId:b.id,bookingStatus:"confirmed"};
 }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
}

const safe=(s,max=180)=>typeof s==="string"?s.trim().slice(0,max):"";
installMobilityRoutes(app,{pool,auth,admin,safe});
app.get("/healthz",async(_req,res)=>{try{await pool.query("SELECT 1");res.json({ok:true,service:"TOBI WORLD WIDE CAMPUS API"})}catch{res.status(503).json({ok:false})}});
app.post("/api/auth/register",async(_req,res)=>res.status(403).json({error:"Student registration is disabled. Student access will be provided through an approved University of Ilorin portal integration."}));
app.post("/api/auth/login",async(req,res)=>{try{const email=safe(req.body.email,180).toLowerCase(),password=String(req.body.password||"");const q=await pool.query("SELECT * FROM users WHERE email=$1",[email]);if(!q.rowCount||!await bcrypt.compare(password,q.rows[0].password_hash))return res.status(401).json({error:"Email or password is incorrect."});if(q.rows[0].role!=="admin")return res.status(403).json({error:"Student sign-in is reserved for the approved University of Ilorin portal integration. Administrator sign-in remains available."});const user=cleanUser(q.rows[0]),token=jwt.sign({id:user.id,email:user.email,role:user.role},JWT_SECRET,{expiresIn:"7d"});res.json({token,user})}catch{res.status(500).json({error:"Sign-in is temporarily unavailable."})}});
app.get("/api/auth/me",auth,async(req,res)=>{const q=await pool.query("SELECT * FROM users WHERE id=$1",[req.user.id]);if(!q.rowCount)return res.status(401).json({error:"Account not found."});res.json({user:cleanUser(q.rows[0])})});

app.get("/api/resources",async(req,res)=>{const q=safe(req.query.q,100),level=safe(req.query.level,30),type=safe(req.query.type,50);const r=await pool.query("SELECT id,course_code,title,level,resource_type,description,file_url,source_label,created_at FROM resources WHERE approved=true AND ($1='' OR course_code ILIKE '%'||$1||'%' OR title ILIKE '%'||$1||'%') AND ($2='' OR level=$2) AND ($3='' OR resource_type=$3) ORDER BY created_at DESC LIMIT 100",[q,level,type]);res.json({resources:r.rows})});
app.post("/api/admin/resources",auth,admin,async(req,res)=>{const b=req.body,code=safe(b.courseCode,30).toUpperCase(),title=safe(b.title,180),level=safe(b.level,30),type=safe(b.resourceType,50),url=safe(b.fileUrl,1000);if(!code||!title||!level||!type||!/^https:\/\//i.test(url))return res.status(400).json({error:"Provide course, title, level, type and a secure HTTPS resource URL."});const r=await pool.query("INSERT INTO resources(course_code,title,level,resource_type,description,file_url,source_label,approved,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,true,$8) RETURNING *",[code,title,level,type,safe(b.description,1000),url,safe(b.sourceLabel,180),req.user.id]);res.status(201).json({resource:r.rows[0]})});

app.get("/api/opportunities",async(req,res)=>{
 const category=safe(req.query.category,40),q=safe(req.query.q,120);
 const r=await pool.query(`SELECT id,title,category,organisation,summary,eligibility,deadline,application_url,source_url,source_label,last_verified_at,created_at
 FROM opportunities WHERE published=true AND ($1='' OR category=$1)
 AND ($2='' OR title ILIKE '%'||$2||'%' OR organisation ILIKE '%'||$2||'%' OR summary ILIKE '%'||$2||'%')
 ORDER BY deadline ASC NULLS LAST,created_at DESC LIMIT 100`,[category,q]);
 res.json({opportunities:r.rows});
});
app.post("/api/admin/opportunities",auth,admin,async(req,res)=>{
 const b=req.body,title=safe(b.title,180),category=safe(b.category,40),organisation=safe(b.organisation,180),summary=safe(b.summary,2000),eligibility=safe(b.eligibility,2000),url=safe(b.applicationUrl,1000),source=safe(b.sourceUrl,1000),deadline=safe(b.deadline,10);
 const allowed=['Scholarship','Internship','Fellowship','Volunteering','Competition','Graduate programme','Other'];
 if(!title||!allowed.includes(category)||!organisation||!summary||!/^https:\/\//i.test(url)||!/^https:\/\//i.test(source)|| (deadline&&!/^\d{4}-\d{2}-\d{2}$/.test(deadline))) return res.status(400).json({error:"Complete the required fields and provide secure HTTPS application and source links."});
 const r=await pool.query("INSERT INTO opportunities(title,category,organisation,summary,eligibility,deadline,application_url,source_url,source_label,published,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10) RETURNING id,title",[title,category,organisation,summary,eligibility,deadline||null,url,source,safe(b.sourceLabel,180),req.user.id]);
 res.status(201).json({opportunity:r.rows[0]});
});
// Booking marketplace: public listings, authenticated reservation requests, and admin/provider approval.
app.get("/api/transport/trips",async(req,res)=>{await releaseExpiredHolds();const origin=safe(req.query.origin,120),destination=safe(req.query.destination,120),type=safe(req.query.type,20).toLowerCase();const r=await pool.query("SELECT t.id,t.transport_type,t.origin,t.destination,t.departure_at,t.fare_kobo,t.seats_remaining,t.description,p.name AS provider_name FROM transport_trips t JOIN providers p ON p.id=t.provider_id WHERE t.active=true AND p.approved=true AND t.seats_remaining>0 AND ($1='' OR t.origin ILIKE '%'||$1||'%') AND ($2='' OR t.destination ILIKE '%'||$2||'%') AND ($3='' OR t.transport_type=$3) AND t.departure_at>now() ORDER BY t.departure_at LIMIT 100",[origin,destination,["bus","tricycle","keke"].includes(type)?type:""]);res.json({trips:r.rows})});
app.get("/api/hostels/rooms",async(req,res)=>{await releaseExpiredHolds();const q=safe(req.query.q,120),kind=safe(req.query.type,20).toLowerCase(),gender=safe(req.query.gender,20).toLowerCase();const r=await pool.query("SELECT h.id,h.hostel_name,h.address,h.room_type,h.accommodation_type,h.gender,h.price_kobo,h.beds_available,h.facilities,h.description,p.name AS provider_name FROM hostel_rooms h JOIN providers p ON p.id=h.provider_id WHERE h.active=true AND p.approved=true AND h.beds_available>0 AND ($1='' OR h.hostel_name ILIKE '%'||$1||'%' OR h.address ILIKE '%'||$1||'%') AND ($2='' OR h.accommodation_type=$2) AND ($3='' OR h.gender=$3) ORDER BY h.created_at DESC LIMIT 100",[q,["school","private"].includes(kind)?kind:"",["male","female","not_stated"].includes(gender)?gender:""]);res.json({rooms:r.rows})});
// Public guest hostel reservations: no Student Connect account or password is required.
app.post("/api/guest/hostel-bookings",async(req,res)=>{
 await releaseExpiredHolds();
 const fullName=safe(req.body.fullName,120),email=safe(req.body.email,180).toLowerCase(),phone=safe(req.body.phone,30),roomId=safe(req.body.roomId,50),quantity=Math.max(1,Math.min(5,Number(req.body.quantity)||1)),checkIn=safe(req.body.checkIn,20),checkOut=safe(req.body.checkOut,20);
 const start=new Date(checkIn+"T00:00:00Z"),end=new Date(checkOut+"T00:00:00Z"),today=new Date(new Date().toISOString().slice(0,10)+"T00:00:00Z");
 if(!fullName||!email.includes("@")||phone.replace(/[^0-9]/g,"").length<7||!roomId||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(checkIn)||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(checkOut)||!Number.isFinite(start.getTime())||!Number.isFinite(end.getTime())||end<=start||start<today)return res.status(400).json({error:"Enter your name, valid email and phone number, and valid check-in and check-out dates."});
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const room=await client.query("SELECT h.id,h.provider_id,h.price_kobo,h.beds_available FROM hostel_rooms h JOIN providers p ON p.id=h.provider_id WHERE h.id=$1 AND h.active=true AND p.approved=true FOR UPDATE OF h",[roomId]);
  if(!room.rowCount||room.rows[0].beds_available<quantity)throw Object.assign(new Error("This room is no longer available for the selected quantity."),{status:409});
  const x=room.rows[0],amount=Number(x.price_kobo)*quantity,commission=Math.round(amount*.05),accessToken=randomUUID();
  await client.query("UPDATE hostel_rooms SET beds_available=beds_available-$1 WHERE id=$2",[quantity,roomId]);
  const saved=await client.query("INSERT INTO guest_hostel_bookings(access_token,room_id,provider_id,full_name,email,phone,check_in,check_out,quantity,amount_kobo,commission_kobo,provider_due_kobo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,full_name,email,phone,check_in,check_out,quantity,amount_kobo,payment_status,booking_status,expires_at,created_at",[accessToken,roomId,x.provider_id,fullName,email,phone,checkIn,checkOut,quantity,amount,commission,amount-commission]);
  await client.query("COMMIT");
  res.status(201).json({booking:saved.rows[0],accessToken,message:"Your room is held for 15 minutes. Complete secure payment to confirm the reservation."});
 }catch(e){await client.query("ROLLBACK");res.status(e.status||500).json({error:e.status?e.message:"Unable to create your hostel reservation."})}finally{client.release()}
});
app.post("/api/guest/hostel-bookings/:id/payments/flutterwave/initialize",async(req,res)=>{
 if(!process.env.Flutter_wave)return res.status(503).json({error:"Online payment is not configured. No payment has been taken."});
 const id=safe(req.params.id,50),token=safe(req.body.accessToken,80),found=await pool.query("SELECT * FROM guest_hostel_bookings WHERE id=$1 AND access_token=$2",[id,token]);
 if(!found.rowCount)return res.status(404).json({error:"Reservation not found. Please restart your booking."});
 const b=found.rows[0];
 if(b.payment_status!=="pending"||b.booking_status!=="awaiting_payment"||new Date(b.expires_at).getTime()<=Date.now())return res.status(409).json({error:"This reservation hold has expired. Please select the room again."});
 const reference="GUEST-HOSTEL-"+b.id+"-"+randomUUID(),callback=process.env.FLUTTERWAVE_GUEST_HOSTEL_CALLBACK_URL||"https://tobi-world-wide-campus.onrender.com/?payment=flutterwave-guest-hostel";
 try{
  const response=await fetch("https://api.flutterwave.com/v3/payments",{method:"POST",headers:{Authorization:"Bearer "+process.env.Flutter_wave,"Content-Type":"application/json"},body:JSON.stringify({tx_ref:reference,amount:Number(b.amount_kobo)/100,currency:"NGN",redirect_url:callback,customer:{email:b.email,name:b.full_name,phonenumber:b.phone},customizations:{title:"UNILORIN STUDENT CONNECT",description:"Hostel reservation payment"},meta:{guestHostelBookingId:b.id,service:"Hostel reservation"}})});
  const data=await response.json();
  if(!response.ok||data.status!=="success"||!data.data?.link)return res.status(502).json({error:data.message||"Flutterwave could not initialise this payment."});
  await pool.query("UPDATE guest_hostel_bookings SET payment_reference=$1 WHERE id=$2 AND access_token=$3",[reference,id,token]);
  res.json({authorizationUrl:data.data.link,reference,expiresAt:b.expires_at});
 }catch{return res.status(502).json({error:"Unable to connect to Flutterwave. Please try again."})}
});
app.post("/api/guest/hostel-bookings/verify",async(req,res)=>{
 if(!process.env.Flutter_wave)return res.status(503).json({error:"Online payment verification is not configured."});
 const reference=safe(req.body.reference,220),transactionId=safe(req.body.transactionId,40),token=safe(req.body.accessToken,80);
 if(!reference||!transactionId||!token)return res.status(400).json({error:"Missing guest reservation payment details."});
 try{
  const response=await fetch("https://api.flutterwave.com/v3/transactions/"+encodeURIComponent(transactionId)+"/verify",{headers:{Authorization:"Bearer "+process.env.Flutter_wave}});
  const data=await response.json(),tx=data.data;
  if(!response.ok||data.status!=="success"||tx?.status!=="successful"||tx?.currency!=="NGN"||tx?.tx_ref!==reference)return res.status(402).json({error:"Payment has not been verified. Your reservation is not confirmed."});
  const client=await pool.connect();
  try{
   await client.query("BEGIN");
   const found=await client.query("SELECT * FROM guest_hostel_bookings WHERE payment_reference=$1 AND access_token=$2 FOR UPDATE",[reference,token]);
   if(!found.rowCount){await client.query("ROLLBACK");return res.status(404).json({error:"Guest reservation payment reference not found."})}
   const b=found.rows[0];
   if(Math.round(Number(tx.amount)*100)!==Number(b.amount_kobo)){await client.query("ROLLBACK");return res.status(402).json({error:"Payment amount does not match the reservation."})}
   if(b.payment_status==="paid"){await client.query("COMMIT");return res.json({message:"Your hostel booking is confirmed.",bookingId:b.id,bookingStatus:b.booking_status})}
   if(b.booking_status!=="awaiting_payment"||new Date(b.expires_at).getTime()<=Date.now()){
    if(b.booking_status==="awaiting_payment")await client.query("UPDATE hostel_rooms SET beds_available=beds_available+$1 WHERE id=$2",[b.quantity,b.room_id]);
    await client.query("UPDATE guest_hostel_bookings SET payment_status='paid',booking_status='cancelled' WHERE id=$1",[b.id]);
    await client.query("COMMIT");
    return res.status(409).json({error:"Payment arrived after the room hold expired. The reservation was not confirmed; a refund is required.",refundRequired:true});
   }
   await client.query("UPDATE guest_hostel_bookings SET payment_status='paid',booking_status='confirmed',expires_at=NULL WHERE id=$1",[b.id]);
   await client.query("COMMIT");
   res.json({message:"Your hostel booking is confirmed.",bookingId:b.id,bookingStatus:"confirmed"});
  }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
 }catch(e){res.status(502).json({error:"Unable to complete reservation verification."})}
});
app.get("/api/guest/hostel-bookings/:id",async(req,res)=>{
 const token=safe(req.query.accessToken,80);
 const r=await pool.query("SELECT b.id,b.full_name,b.email,b.phone,b.check_in,b.check_out,b.quantity,b.amount_kobo,b.payment_status,b.booking_status,b.created_at,h.hostel_name,h.address,h.room_type,p.name AS provider_name FROM guest_hostel_bookings b JOIN hostel_rooms h ON h.id=b.room_id JOIN providers p ON p.id=b.provider_id WHERE b.id=$1 AND b.access_token=$2",[req.params.id,token]);
 if(!r.rowCount)return res.status(404).json({error:"Reservation not found."});
 res.json({booking:r.rows[0]});
});
app.post("/api/bookings",auth,async(req,res)=>{await releaseExpiredHolds();const type=safe(req.body.serviceType,20),itemId=safe(req.body.itemId,50),qty=Math.max(1,Math.min(5,Number(req.body.quantity)||1));if(!['transport','hostel'].includes(type)||!itemId)return res.status(400).json({error:"Choose a valid listing."});const client=await pool.connect();try{await client.query("BEGIN");let item,providerId,amount;if(type==='transport'){const r=await client.query("SELECT id,provider_id,fare_kobo,seats_remaining FROM transport_trips WHERE id=$1 AND active=true FOR UPDATE",[itemId]);item=r.rows[0];if(!item||item.seats_remaining<qty)throw Object.assign(new Error("Not enough seats are available."),{status:409});await client.query("UPDATE transport_trips SET seats_remaining=seats_remaining-$1 WHERE id=$2",[qty,itemId]);providerId=item.provider_id;amount=item.fare_kobo*qty}else{const r=await client.query("SELECT id,provider_id,price_kobo,beds_available FROM hostel_rooms WHERE id=$1 AND active=true FOR UPDATE",[itemId]);item=r.rows[0];if(!item||item.beds_available<qty)throw Object.assign(new Error("Not enough beds are available."),{status:409});await client.query("UPDATE hostel_rooms SET beds_available=beds_available-$1 WHERE id=$2",[qty,itemId]);providerId=item.provider_id;amount=item.price_kobo*qty}const commission=Math.round(amount*0.05),due=amount-commission;const paymentMethod=safe(req.body.paymentMethod,20)||"gateway";if(!["gateway","wallet"].includes(paymentMethod))throw Object.assign(new Error("Choose a supported payment method."),{status:400});if(paymentMethod==="wallet"){await client.query("INSERT INTO wallets(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",[req.user.id]);const w=await client.query("SELECT balance_kobo FROM wallets WHERE user_id=$1 FOR UPDATE",[req.user.id]);if(Number(w.rows[0].balance_kobo)<amount)throw Object.assign(new Error("Your wallet balance is too low. Fund your wallet or choose online payment."),{status:409})}const b=await client.query("INSERT INTO bookings(user_id,provider_id,service_type,trip_id,room_id,quantity,amount_kobo,commission_kobo,provider_due_kobo,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '15 minutes') RETURNING id,service_type,amount_kobo,commission_kobo,provider_due_kobo,payment_status,booking_status,expires_at,created_at",[req.user.id,providerId,type,type==='transport'?itemId:null,type==='hostel'?itemId:null,qty,amount,commission,due]);if(paymentMethod==="wallet"){await client.query("UPDATE wallets SET balance_kobo=balance_kobo-$1,updated_at=now() WHERE user_id=$2",[amount,req.user.id]);await client.query("UPDATE bookings SET payment_status='paid',booking_status='confirmed',expires_at=NULL WHERE id=$1",[b.rows[0].id]);await client.query("INSERT INTO wallet_transactions(user_id,kind,status,amount_kobo,reference,description,booking_id,posted_at) VALUES($1,'debit','posted',$2,$3,'Transport/hostel booking payment',$4,now())",[req.user.id,amount,"BOOKING-"+b.rows[0].id,b.rows[0].id]);b.rows[0].payment_status="paid";b.rows[0].booking_status="confirmed"}await client.query("COMMIT");res.status(201).json({booking:b.rows[0],message:paymentMethod==="wallet"?"Booking confirmed and wallet payment completed.":"A 15-minute reservation hold has been created. Complete payment before it expires."})}catch(e){await client.query("ROLLBACK");res.status(e.status||500).json({error:e.status?e.message:"Unable to create reservation."})}finally{client.release()}});


 // Wallet: ledger-backed balance; credits are posted only after Flutterwave verification.
 app.get("/api/wallet",auth,async(req,res)=>{
  await pool.query("INSERT INTO wallets(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",[req.user.id]);
  const [w,t]=await Promise.all([pool.query("SELECT balance_kobo,updated_at FROM wallets WHERE user_id=$1",[req.user.id]),pool.query("SELECT id,kind,status,amount_kobo,reference,description,created_at,posted_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50",[req.user.id])]);
  res.json({wallet:w.rows[0],transactions:t.rows});
 });
 app.post("/api/wallet/topups/initialize",auth,async(req,res)=>{
  if(!process.env.Flutter_wave)return res.status(503).json({error:"Wallet funding is not configured. No payment has been taken."});
  const amount=Math.round(Number(req.body.amountNaira)*100);
  if(!Number.isSafeInteger(amount)||amount<10000||amount>50000000)return res.status(400).json({error:"Enter a wallet top-up between ₦100 and ₦500,000."});
  await pool.query("INSERT INTO wallets(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",[req.user.id]);
  const reference="WALLET-"+randomUUID();
  const u=await pool.query("SELECT email,full_name FROM users WHERE id=$1",[req.user.id]);
  try{
   const response=await fetch("https://api.flutterwave.com/v3/payments",{method:"POST",headers:{Authorization:"Bearer "+process.env.Flutter_wave,"Content-Type":"application/json"},body:JSON.stringify({tx_ref:reference,amount:amount/100,currency:"NGN",redirect_url:process.env.FLUTTERWAVE_WALLET_CALLBACK_URL||"https://tobi-world-wide-campus.onrender.com/?payment=flutterwave-wallet",customer:{email:u.rows[0].email,name:u.rows[0].full_name},customizations:{title:"UNILORIN STUDENT CONNECT WALLET",description:"Wallet top-up"}})});
   const data=await response.json();
   if(!response.ok||data.status!=="success"||!data.data?.link)return res.status(502).json({error:data.message||"Flutterwave could not initialise wallet funding."});
   await pool.query("INSERT INTO wallet_transactions(user_id,kind,status,amount_kobo,reference,description) VALUES($1,'credit','pending',$2,$3,'Wallet top-up')",[req.user.id,amount,reference]);
   res.json({authorizationUrl:data.data.link,reference});
  }catch{return res.status(502).json({error:"Unable to connect to Flutterwave. Please try again."})}
 });
 app.post("/api/wallet/topups/verify",auth,async(req,res)=>{
  if(!process.env.Flutter_wave)return res.status(503).json({error:"Wallet funding is not configured."});
  const reference=safe(req.body.reference,180),transactionId=safe(req.body.transactionId,40);
  if(!reference.startsWith("WALLET-")||!transactionId)return res.status(400).json({error:"Invalid wallet payment details."});
  const pending=await pool.query("SELECT amount_kobo FROM wallet_transactions WHERE reference=$1 AND user_id=$2 AND kind='credit'",[reference,req.user.id]);
  if(!pending.rowCount)return res.status(404).json({error:"Wallet top-up reference not found."});
  try{
   const response=await fetch("https://api.flutterwave.com/v3/transactions/"+encodeURIComponent(transactionId)+"/verify",{headers:{Authorization:"Bearer "+process.env.Flutter_wave}});
   const data=await response.json(),tx=data.data;
   if(!response.ok||data.status!=="success"||tx?.status!=="successful"||tx?.currency!=="NGN"||tx?.tx_ref!==reference||Math.round(Number(tx.amount)*100)!==Number(pending.rows[0].amount_kobo))return res.status(402).json({error:"Wallet payment could not be verified. Your balance has not been changed."});
   const client=await pool.connect();
   try{
    await client.query("BEGIN");
    const locked=await client.query("SELECT * FROM wallet_transactions WHERE reference=$1 AND user_id=$2 FOR UPDATE",[reference,req.user.id]);
    if(locked.rows[0].status!=="posted"){
     await client.query("INSERT INTO wallets(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",[req.user.id]);
     await client.query("UPDATE wallets SET balance_kobo=balance_kobo+$1,updated_at=now() WHERE user_id=$2",[locked.rows[0].amount_kobo,req.user.id]);
     await client.query("UPDATE wallet_transactions SET status='posted',posted_at=now() WHERE id=$1",[locked.rows[0].id]);
    }
    const w=await client.query("SELECT balance_kobo FROM wallets WHERE user_id=$1",[req.user.id]);
    await client.query("COMMIT");
    res.json({message:"Wallet funded successfully.",balance_kobo:w.rows[0].balance_kobo});
   }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
  }catch(e){res.status(502).json({error:"Wallet verification is temporarily unavailable."})}
 });
 app.post("/api/bookings/:id/pay-wallet",auth,async(req,res)=>{
  await releaseExpiredHolds();
  const client=await pool.connect();
  try{
   await client.query("BEGIN");
   const found=await client.query("SELECT id,user_id,amount_kobo,payment_status,booking_status FROM bookings WHERE id=$1 AND user_id=$2 FOR UPDATE",[req.params.id,req.user.id]);
   if(!found.rowCount)throw Object.assign(new Error("Booking not found."),{status:404});
   const b=found.rows[0];
   if(b.payment_status==="paid"&&b.booking_status==="confirmed"){await client.query("COMMIT");return res.json({message:"This booking is already paid and confirmed."})}
   if(b.payment_status!=="pending"||b.booking_status!=="awaiting_payment")throw Object.assign(new Error("This booking is no longer awaiting payment."),{status:409});
   await client.query("INSERT INTO wallets(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING",[req.user.id]);
   const w=await client.query("SELECT balance_kobo FROM wallets WHERE user_id=$1 FOR UPDATE",[req.user.id]);
   if(Number(w.rows[0].balance_kobo)<Number(b.amount_kobo))throw Object.assign(new Error("Your wallet balance is too low. Fund your wallet or choose online payment."),{status:409});
   await client.query("UPDATE wallets SET balance_kobo=balance_kobo-$1,updated_at=now() WHERE user_id=$2",[b.amount_kobo,req.user.id]);
   await client.query("UPDATE bookings SET payment_status='paid',booking_status='confirmed',expires_at=NULL WHERE id=$1",[b.id]);
   await client.query("INSERT INTO wallet_transactions(user_id,kind,status,amount_kobo,reference,description,booking_id,posted_at) VALUES($1,'debit','posted',$2,$3,'Booking payment',$4,now())",[req.user.id,b.amount_kobo,"BOOKING-"+b.id,b.id]);
   await client.query("COMMIT");res.json({message:"Wallet payment successful. Booking confirmed."});
  }catch(e){await client.query("ROLLBACK");res.status(e.status||500).json({error:e.status?e.message:"Wallet payment could not be completed."})}finally{client.release()}
 });
 app.get("/api/chats",auth,async(req,res)=>{
  const r=await pool.query("SELECT b.id,b.service_type,b.booking_status,b.payment_status,b.created_at,u.full_name AS passenger_name,p.name AS provider_name,p.user_id AS driver_id FROM bookings b JOIN users u ON u.id=b.user_id JOIN providers p ON p.id=b.provider_id WHERE b.service_type='transport' AND b.payment_status='paid' AND (b.user_id=$1 OR p.user_id=$1) AND b.booking_status<>'cancelled' ORDER BY b.created_at DESC LIMIT 100",[req.user.id]);
  res.json({chats:r.rows});
 });
 app.get("/api/bookings/:id/messages",auth,async(req,res)=>{
  const b=await pool.query("SELECT b.id,b.user_id,p.user_id AS driver_id,b.service_type,b.payment_status FROM bookings b JOIN providers p ON p.id=b.provider_id WHERE b.id=$1",[req.params.id]);
  if(!b.rowCount||b.rows[0].service_type!=="transport"||b.rows[0].payment_status!=="paid"||![b.rows[0].user_id,b.rows[0].driver_id].includes(req.user.id))return res.status(404).json({error:"This ride chat is not available to this account."});
  const m=await pool.query("SELECT m.id,m.sender_id,m.message,m.created_at,u.full_name AS sender_name,(m.sender_id=$2) AS is_mine FROM booking_messages m JOIN users u ON u.id=m.sender_id WHERE m.booking_id=$1 ORDER BY m.created_at ASC LIMIT 200",[req.params.id,req.user.id]);
  res.json({messages:m.rows,driverAssigned:Boolean(b.rows[0].driver_id)});
 });
 app.post("/api/bookings/:id/messages",auth,async(req,res)=>{
  const message=safe(req.body.message,2000);
  if(!message)return res.status(400).json({error:"Write a message first."});
  const b=await pool.query("SELECT b.id,b.user_id,p.user_id AS driver_id,b.service_type,b.booking_status,b.payment_status FROM bookings b JOIN providers p ON p.id=b.provider_id WHERE b.id=$1",[req.params.id]);
  if(!b.rowCount||b.rows[0].service_type!=="transport"||b.rows[0].payment_status!=="paid"||![b.rows[0].user_id,b.rows[0].driver_id].includes(req.user.id))return res.status(404).json({error:"This ride chat is not available to this account."});
  if(b.rows[0].booking_status==="cancelled")return res.status(409).json({error:"Chat is closed for cancelled rides."});
  const r=await pool.query("INSERT INTO booking_messages(booking_id,sender_id,message) VALUES($1,$2,$3) RETURNING id,sender_id,message,created_at",[req.params.id,req.user.id,message]);
  res.status(201).json({message:r.rows[0]});
 });
 app.patch("/api/admin/providers/:id/driver",auth,admin,async(req,res)=>{
  const userId=safe(req.body.userId,50);
  if(!/^[0-9a-f-]{36}$/i.test(userId))return res.status(400).json({error:"Enter a valid driver account ID."});
  const r=await pool.query("UPDATE providers SET user_id=$1 WHERE id=$2 AND provider_type='transport' RETURNING id,name,user_id",[userId,req.params.id]);
  if(!r.rowCount)return res.status(404).json({error:"Transport provider not found."});
  res.json({provider:r.rows[0],message:"Driver account linked. Ride chat is now available for this provider's bookings."});
 });

app.post("/api/payments/flutterwave/initialize",auth,async(req,res)=>{
 if(!process.env.Flutter_wave)return res.status(503).json({error:"Flutterwave is not configured yet. No payment has been taken."});
 const id=safe(req.body.bookingId,50);
 const r=await pool.query("SELECT b.id,b.amount_kobo,b.payment_status,b.booking_status,b.expires_at,u.email,u.full_name FROM bookings b JOIN users u ON u.id=b.user_id WHERE b.id=$1 AND b.user_id=$2",[id,req.user.id]);
 if(!r.rowCount)return res.status(404).json({error:"Booking not found."});
 const b=r.rows[0];
 if(b.payment_status!=="pending"||b.booking_status!=="awaiting_payment"||!b.expires_at||new Date(b.expires_at).getTime()<=Date.now())return res.status(409).json({error:"This reservation hold has expired. Please make a new booking."});
 const reference=b.id+"-"+randomUUID();
 const callback=process.env.FLUTTERWAVE_CALLBACK_URL||"https://tobi-world-wide-campus.onrender.com/?payment=flutterwave";
 try{
  const response=await fetch("https://api.flutterwave.com/v3/payments",{method:"POST",headers:{Authorization:"Bearer "+process.env.Flutter_wave,"Content-Type":"application/json"},body:JSON.stringify({tx_ref:reference,amount:Number(b.amount_kobo)/100,currency:"NGN",redirect_url:callback,customer:{email:b.email,name:b.full_name},customizations:{title:"UNILORIN STUDENT CONNECT",description:"Hostel and transport booking payment"},meta:{bookingId:b.id,service:"UNILORIN STUDENT CONNECT"}})});
  const data=await response.json();
  if(!response.ok||data.status!=="success"||!data.data?.link)return res.status(502).json({error:data.message||"Flutterwave could not initialise this payment."});
  await pool.query("UPDATE bookings SET payment_reference=$1 WHERE id=$2 AND payment_status='pending' AND booking_status='awaiting_payment'",[reference,b.id]);
  res.json({authorizationUrl:data.data.link,reference,expiresAt:b.expires_at});
 }catch{return res.status(502).json({error:"Unable to connect to Flutterwave. Please try again."})}
});
app.post("/api/payments/flutterwave/verify",auth,async(req,res)=>{
 if(!process.env.Flutter_wave)return res.status(503).json({error:"Flutterwave is not configured yet."});
 const reference=safe(req.body.reference,180),transactionId=safe(req.body.transactionId,40);
 if(!reference||!transactionId)return res.status(400).json({error:"Missing Flutterwave transaction details."});
 const owner=await pool.query("SELECT id FROM bookings WHERE payment_reference=$1 AND user_id=$2",[reference,req.user.id]);
 if(!owner.rowCount)return res.status(404).json({error:"Payment reference not found."});
 try{
  const result=await settleFlutterwaveReference(reference,transactionId);
  if(result.refundRequired)return res.status(409).json({error:"Payment arrived after the reservation expired. The booking was not confirmed; a refund is required.",refundRequired:true});
  if(!result.verified)return res.status(402).json({error:"Payment has not been verified as successful."});
  res.json({message:"Payment verified and booking confirmed.",bookingId:result.bookingId,bookingStatus:result.bookingStatus});
 }catch{return res.status(502).json({error:"Payment verification is temporarily unavailable."})}
});

app.post("/api/transport/delays",auth,async(req,res)=>{const route=safe(req.body.route,180),details=safe(req.body.details,1000);if(!route||!details)return res.status(400).json({error:"Enter the affected route and a short description."});const r=await pool.query("INSERT INTO transport_delay_reports(user_id,route,details) VALUES($1,$2,$3) RETURNING id,route,details,status,created_at",[req.user.id,route,details]);res.status(201).json({report:r.rows[0],message:"Delay report submitted."})});
app.get("/api/admin/transport/delays",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT d.id,d.route,d.details,d.status,d.created_at,u.full_name FROM transport_delay_reports d JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 100");res.json({reports:r.rows})});
app.get("/api/bookings/mine",auth,async(req,res)=>{await releaseExpiredHolds();const r=await pool.query("SELECT b.id,b.service_type,b.quantity,b.amount_kobo,b.commission_kobo,b.provider_due_kobo,b.payment_status,b.booking_status,b.expires_at,b.created_at,t.origin AS trip_origin,t.destination AS trip_destination,t.departure_at,t.transport_type,p.name AS provider_name,du.full_name AS driver_name,h.hostel_name,h.address AS hostel_address,h.room_type FROM bookings b LEFT JOIN transport_trips t ON t.id=b.trip_id LEFT JOIN hostel_rooms h ON h.id=b.room_id LEFT JOIN providers p ON p.id=b.provider_id LEFT JOIN users du ON du.id=p.user_id WHERE b.user_id=$1 ORDER BY b.created_at DESC LIMIT 100",[req.user.id]);res.json({bookings:r.rows})});
app.get("/api/admin/bookings",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT b.id,b.service_type,b.amount_kobo,b.commission_kobo,b.provider_due_kobo,b.payment_status,b.booking_status,b.created_at,u.full_name,u.email,NULL::text AS phone,p.name AS provider_name FROM bookings b LEFT JOIN users u ON u.id=b.user_id JOIN providers p ON p.id=b.provider_id UNION ALL SELECT g.id,'hostel' AS service_type,g.amount_kobo,g.commission_kobo,g.provider_due_kobo,g.payment_status,g.booking_status,g.created_at,g.full_name,g.email,g.phone,p.name AS provider_name FROM guest_hostel_bookings g JOIN providers p ON p.id=g.provider_id ORDER BY created_at DESC LIMIT 300");res.json({bookings:r.rows})});
app.get("/api/admin/providers",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT id,name,provider_type,phone,approved,user_id,created_at FROM providers ORDER BY created_at DESC LIMIT 200");res.json({providers:r.rows})});
app.patch("/api/admin/providers/:id/approve",auth,admin,async(req,res)=>{const approved=req.body.approved===true;const r=await pool.query("UPDATE providers SET approved=$1 WHERE id=$2 RETURNING id,name,provider_type,approved",[approved,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Provider not found."});res.json({provider:r.rows[0]})});
app.post("/api/admin/providers",auth,admin,async(req,res)=>{const name=safe(req.body.name,160),type=safe(req.body.providerType,20),phone=safe(req.body.phone,30);if(!name||!phone||!['transport','hostel'].includes(type))return res.status(400).json({error:"Enter provider name, phone and valid provider type."});const r=await pool.query("INSERT INTO providers(name,provider_type,phone,approved) VALUES($1,$2,$3,false) RETURNING *",[name,type,phone]);res.status(201).json({provider:r.rows[0]})});
app.post("/api/admin/transport/trips",auth,admin,async(req,res)=>{const b=req.body,provider=safe(b.providerId,50),origin=safe(b.origin,120),destination=safe(b.destination,120),fare=Math.round(Number(b.fareNaira)*100),capacity=Math.floor(Number(b.capacity)),departure=new Date(b.departureAt),type=safe(b.transportType,20).toLowerCase();if(!provider||!origin||!destination||!["bus","tricycle","keke"].includes(type)||!Number.isFinite(fare)||fare<100||!Number.isInteger(capacity)||capacity<1||!Number.isFinite(departure.getTime()))return res.status(400).json({error:"Complete all trip fields with a valid type, fare, capacity and departure."});const r=await pool.query("INSERT INTO transport_trips(provider_id,transport_type,origin,destination,departure_at,fare_kobo,capacity,seats_remaining,description,active) SELECT id,$2,$3,$4,$5,$6,$7,$7,$8,true FROM providers WHERE id=$1 AND approved=true AND provider_type='transport' RETURNING *",[provider,type,origin,destination,departure,fare,capacity,safe(b.description,500)]);if(!r.rowCount)return res.status(404).json({error:"Approved transport provider not found."});res.status(201).json({trip:r.rows[0]})});
app.post("/api/admin/hostels/rooms",auth,admin,async(req,res)=>{const b=req.body,provider=safe(b.providerId,50),name=safe(b.hostelName,160),address=safe(b.address,240),room=safe(b.roomType,100),price=Math.round(Number(b.priceNaira)*100),beds=Math.floor(Number(b.bedsAvailable)),kind=safe(b.accommodationType,20).toLowerCase(),gender=safe(b.gender,20).toLowerCase();if(!provider||!name||!address||!room||!["school","private"].includes(kind)||!["male","female","not_stated"].includes(gender)||!Number.isFinite(price)||price<100||!Number.isInteger(beds)||beds<1)return res.status(400).json({error:"Complete all hostel fields with a valid type, gender, price and bed count."});const r=await pool.query("INSERT INTO hostel_rooms(provider_id,hostel_name,address,room_type,accommodation_type,gender,price_kobo,beds_available,facilities,description,active) SELECT id,$2,$3,$4,$5,$6,$7,$8,$9,$10,true FROM providers WHERE id=$1 AND approved=true AND provider_type='hostel' RETURNING *",[provider,name,address,room,kind,gender,price,beds,safe(b.facilities,500),safe(b.description,1000)]);if(!r.rowCount)return res.status(404).json({error:"Approved hostel provider not found."});res.status(201).json({room:r.rows[0]})});
app.get("/api/announcements",async(_req,res)=>{const r=await pool.query("SELECT id,title,body,source_url,source_label,created_at FROM announcements WHERE published=true ORDER BY created_at DESC LIMIT 50");res.json({announcements:r.rows})});
app.post("/api/admin/announcements",auth,admin,async(req,res)=>{const title=safe(req.body.title,180),body=safe(req.body.body,4000),url=safe(req.body.sourceUrl,1000);if(!title||!body)return res.status(400).json({error:"Title and announcement text are required."});const r=await pool.query("INSERT INTO announcements(title,body,source_url,source_label,published,created_by) VALUES($1,$2,$3,$4,true,$5) RETURNING *",[title,body,url,safe(req.body.sourceLabel,180),req.user.id]);res.status(201).json({announcement:r.rows[0]})});
app.get("/api/admin/overview",auth,admin,async(_req,res)=>{const [users,resources,news,opportunities]=await Promise.all([pool.query("SELECT count(*)::int AS count FROM users"),pool.query("SELECT count(*)::int AS count FROM resources"),pool.query("SELECT count(*)::int AS count FROM announcements"),pool.query("SELECT count(*)::int AS count FROM opportunities")]);res.json({users:users.rows[0].count,resources:resources.rows[0].count,announcements:news.rows[0].count,opportunities:opportunities.rows[0].count})});
app.get("/api/admin/control-room",auth,admin,async(_req,res)=>{
 const [users,resources,announcements,opportunities,providers,pendingProviders,trips,rooms,bookings,paidBookings,pendingPayments,delayReports,tutorQuestions,requests]=await Promise.all([
  pool.query("SELECT count(*)::int AS n FROM users"),
  pool.query("SELECT count(*)::int AS n FROM resources"),
  pool.query("SELECT count(*)::int AS n FROM announcements"),
  pool.query("SELECT count(*)::int AS n FROM opportunities"),
  pool.query("SELECT count(*)::int AS n FROM providers"),
  pool.query("SELECT count(*)::int AS n FROM providers WHERE approved=false"),
  pool.query("SELECT count(*)::int AS n FROM transport_trips"),
  pool.query("SELECT count(*)::int AS n FROM hostel_rooms"),
  pool.query("SELECT count(*)::int AS n FROM bookings"),
  pool.query("SELECT count(*)::int AS n FROM bookings WHERE payment_status='paid'"),
  pool.query("SELECT count(*)::int AS n FROM bookings WHERE payment_status='pending'"),
  pool.query("SELECT count(*)::int AS n FROM transport_delay_reports WHERE status='open'"),
  pool.query("SELECT count(*)::int AS n FROM tutor_logs"),
  pool.query("SELECT count(*)::int AS n FROM admin_feature_requests WHERE status IN ('draft','approved','in_progress')")
 ]);
 const n=q=>q.rows[0].n;
 res.json({users:n(users),resources:n(resources),announcements:n(announcements),opportunities:n(opportunities),providers:n(providers),pendingProviders:n(pendingProviders),trips:n(trips),rooms:n(rooms),bookings:n(bookings),paidBookings:n(paidBookings),pendingPayments:n(pendingPayments),openDelayReports:n(delayReports),tutorQuestions:n(tutorQuestions),openFeatureRequests:n(requests)});
});
app.get("/api/admin/users",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT id,full_name,email,faculty,department,level,role,created_at FROM users ORDER BY created_at DESC LIMIT 150");res.json({users:r.rows})});
app.get("/api/admin/feature-requests",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT id,request_text,feature_title,implementation_plan,acceptance_criteria,status,created_at,updated_at FROM admin_feature_requests ORDER BY created_at DESC LIMIT 100");res.json({requests:r.rows})});
app.patch("/api/admin/feature-requests/:id/status",auth,admin,async(req,res)=>{const status=safe(req.body.status,20);if(!["approved","in_progress","completed","rejected"].includes(status))return res.status(400).json({error:"Choose a valid feature request status."});const r=await pool.query("UPDATE admin_feature_requests SET status=$1,updated_at=now() WHERE id=$2 RETURNING id,status",[status,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Feature request not found."});res.json({request:r.rows[0]})});
app.post("/api/admin/assistant",auth,admin,async(req,res)=>{
 const request=safe(req.body.request,4000);if(request.length<12)return res.status(400).json({error:"Describe the feature or change in a little more detail."});
 if(!process.env.OPENAI_API_KEY)return res.status(503).json({error:"Admin AI is not activated. Configure OPENAI_API_KEY on the campus API service."});
 try{
  const response=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{"Authorization":"Bearer "+process.env.OPENAI_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({model:process.env.OPENAI_MODEL||"gpt-4.1-mini",instructions:"You are the implementation planning assistant for UNILORIN STUDENT CONNECT, an independent student platform. Convert the administrator's feature request into a safe, practical implementation brief. You cannot access or edit code, databases, GitHub, Render, payments, or user accounts. Never claim you implemented or deployed anything. Do not invent existing API endpoints or capabilities. Flag security, privacy, cost, moderation, university approval, and data-protection considerations. Respond in concise plain text with exactly these headings: FEATURE TITLE, WHAT IT SHOULD DO, IMPLEMENTATION STEPS, DATA AND SECURITY, ACCEPTANCE CHECKLIST, RISKS AND APPROVALS. Make clear which actions require the platform owner's approval. If request is vague, state assumptions and the most important clarification.",input:request,max_output_tokens:1100})});
  const data=await response.json();if(!response.ok)throw new Error(data.error?.message||"AI provider error");
  const plan=data.output?.flatMap(x=>x.content||[]).filter(x=>x.type==="output_text").map(x=>x.text).join("\n")||"The assistant could not create a plan. Please refine the request.";
  const title=(plan.match(/FEATURE TITLE\s*\n([^\n]+)/i)||[])[1]?.trim().slice(0,180)||request.slice(0,180);
  const saved=await pool.query("INSERT INTO admin_feature_requests(requested_by,request_text,feature_title,implementation_plan,acceptance_criteria) VALUES($1,$2,$3,$4,$5) RETURNING id,status,created_at",[req.user.id,request,title,plan,plan.slice(0,3000)]);
  res.json({plan,request:saved.rows[0]});
 }catch(e){res.status(502).json({error:"Admin AI could not prepare a plan. Please try again later."})}
});
app.post("/api/tutor",auth,async(req,res)=>{const question=safe(req.body.question,5000);if(question.length<3)return res.status(400).json({error:"Enter a question for the tutor."});if(!process.env.OPENAI_API_KEY)return res.status(503).json({error:"AI tutor is not activated yet. The platform owner must configure an AI API key."});try{await pool.query("INSERT INTO tutor_logs(user_id,question) VALUES($1,$2)",[req.user.id,question]);const response=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{"Authorization":"Bearer "+process.env.OPENAI_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({model:process.env.OPENAI_MODEL||"gpt-4.1-mini",instructions:"You are the TOBI WORLD WIDE CAMPUS academic tutor. Explain clearly, teach step by step, encourage academic integrity, and never invent university policies, references or results. If uncertain, say so.",input:question,max_output_tokens:900})});const data=await response.json();if(!response.ok)throw new Error(data.error?.message||"AI provider error");const answer=data.output?.flatMap(x=>x.content||[]).filter(x=>x.type==="output_text").map(x=>x.text).join("\n")||"I could not produce an answer. Please try again.";res.json({answer})}catch(e){res.status(502).json({error:"The AI tutor could not respond. Please try again later."})}});
// Welfare and feedback: students see only their own messages; administrators see all.
const feedbackCategories=['Welfare','Academic','Safety','Platform','Privacy','Other'],feedbackStatuses=['open','in_review','resolved'];
app.post("/api/feedback",auth,async(req,res)=>{
 const category=safe(req.body.category,30),subject=safe(req.body.subject,160),message=safe(req.body.message,3000);
 if(!feedbackCategories.includes(category)||!subject||message.length<10)return res.status(400).json({error:"Choose a category, add a subject and write at least 10 characters."});
 try{const r=await pool.query("INSERT INTO feedback(user_id,category,subject,message) VALUES($1,$2,$3,$4) RETURNING id,status,created_at",[req.user.id,category,subject,message]);res.status(201).json({feedback:r.rows[0],message:"Your message has been sent to the administrator."})}
 catch(e){console.error("Feedback save failed",e);res.status(500).json({error:"Unable to send your message right now."})}
});
app.get("/api/feedback/mine",auth,async(req,res)=>{
 try{const r=await pool.query("SELECT id,category,subject,message,status,admin_reply,created_at FROM feedback WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50",[req.user.id]);res.json({feedback:r.rows})}
 catch(e){console.error("Feedback load failed",e);res.status(500).json({error:"Unable to load your messages."})}
});
app.get("/api/admin/feedback",auth,admin,async(_req,res)=>{
 try{const r=await pool.query("SELECT f.id,f.category,f.subject,f.message,f.status,f.admin_reply,f.created_at,u.full_name,u.email FROM feedback f JOIN users u ON u.id=f.user_id ORDER BY (f.status='resolved'),f.created_at DESC LIMIT 200");res.json({feedback:r.rows})}
 catch(e){console.error("Feedback load failed",e);res.status(500).json({error:"Unable to load feedback."})}
});
app.patch("/api/admin/feedback/:id",auth,admin,async(req,res)=>{
 const status=safe(req.body.status,20),reply=safe(req.body.reply,3000);
 if(!feedbackStatuses.includes(status)||!/^[0-9a-f-]{36}$/i.test(req.params.id))return res.status(400).json({error:"Choose a valid message and status."});
 try{const r=await pool.query("UPDATE feedback SET status=$1,admin_reply=$2,updated_at=now() WHERE id=$3 RETURNING id,status",[status,reply,req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Message not found."});res.json({feedback:r.rows[0]})}
 catch(e){console.error("Feedback update failed",e);res.status(500).json({error:"Unable to update the message."})}
});
app.use((err,_req,res,_next)=>{console.error(err);res.status(500).json({error:"An unexpected server error occurred."})});
app.listen(PORT,"0.0.0.0",()=>console.log("Campus API listening on "+PORT));
