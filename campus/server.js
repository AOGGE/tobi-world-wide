import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";
import nodemailer from "nodemailer";
import { randomUUID, createHmac, timingSafeEqual, createHash, randomInt } from "node:crypto";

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
CREATE INDEX IF NOT EXISTS trips_search_idx ON transport_trips(active,departure_at);
CREATE INDEX IF NOT EXISTS rooms_search_idx ON hostel_rooms(active,created_at DESC);
CREATE INDEX IF NOT EXISTS bookings_user_idx ON bookings(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS opportunities_public_idx ON opportunities(published,deadline,created_at DESC);
INSERT INTO app_settings(key,value) VALUES('admin_bootstrap_used','false') ON CONFLICT(key) DO NOTHING;
CREATE INDEX IF NOT EXISTS resources_search_idx ON resources(course_code,level,approved);
CREATE INDEX IF NOT EXISTS announcements_published_idx ON announcements(published,created_at DESC);
INSERT INTO resources(course_code,title,level,resource_type,description,file_url,source_label,approved)
SELECT 'FSS-COURSE-OUTLINE','Faculty of Social Sciences official course outline','All levels','Study guide','Official faculty course outline. Confirm current course registration, codes and credit units with your department and student portal.','https://css.socialsciences.unilorin.edu.ng/wp-content/uploads/sites/179/2026/10/FSS-COURSE-OUTLINE.pdf','University of Ilorin · Faculty of Social Sciences',true
WHERE NOT EXISTS (SELECT 1 FROM resources WHERE course_code='FSS-COURSE-OUTLINE' AND title='Faculty of Social Sciences official course outline');`;
await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
await pool.query(schema);
// Migration for databases created before user IDs had a database-side default.
await pool.query("ALTER TABLE users ALTER COLUMN id SET DEFAULT gen_random_uuid()");
const cleanUser=u=>({id:u.id,email:u.email,fullName:u.full_name,faculty:u.faculty,department:u.department,level:u.level,role:u.role});
const ADMIN_PASSWORD_RESET_EMAIL="aransiolaoluwatobigideon@gmail.com";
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
  await client.query("COMMIT");
 }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
}
async function settlePaystackReference(reference){
 const response=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+process.env.PAYSTACK_SECRET_KEY}});
 const data=await response.json();
 if(!response.ok||!data.status) throw new Error("Paystack verification failed.");
 const tx=data.data;
 if(tx.status!=="success"||tx.currency!=="NGN") return {verified:false};
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const found=await client.query("SELECT * FROM bookings WHERE payment_reference=$1 FOR UPDATE",[reference]);
  if(!found.rowCount){await client.query("ROLLBACK");return {verified:false,error:"Booking not found."}}
  const b=found.rows[0];
  if(Number(tx.amount)!==Number(b.amount_kobo)){await client.query("ROLLBACK");return {verified:false,error:"Amount mismatch."}}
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
app.get("/healthz",async(_req,res)=>{try{await pool.query("SELECT 1");res.json({ok:true,service:"TOBI WORLD WIDE CAMPUS API"})}catch{res.status(503).json({ok:false})}});
app.post("/api/auth/register",async(req,res)=>{try{const fullName=safe(req.body.fullName,100),email=safe(req.body.email,180).toLowerCase(),password=String(req.body.password||""),faculty=safe(req.body.faculty,120),department=safe(req.body.department,120),level=safe(req.body.level,30);if(!fullName||!email.includes("@")||password.length<10||!faculty||!department||!level)return res.status(400).json({error:"Complete all fields. Password must be at least 10 characters."});const hash=await bcrypt.hash(password,12);const q=await pool.query("INSERT INTO users(email,password_hash,full_name,faculty,department,level) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[email,hash,fullName,faculty,department,level]);const user=cleanUser(q.rows[0]),token=jwt.sign({id:user.id,email:user.email,role:user.role},JWT_SECRET,{expiresIn:"7d"});res.status(201).json({token,user})}catch(e){res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"An account with this email already exists.":"Unable to create account right now."})}});
app.post("/api/auth/login",async(req,res)=>{try{const email=safe(req.body.email,180).toLowerCase(),password=String(req.body.password||"");const q=await pool.query("SELECT * FROM users WHERE email=$1",[email]);if(!q.rowCount||!await bcrypt.compare(password,q.rows[0].password_hash))return res.status(401).json({error:"Email or password is incorrect."});const user=cleanUser(q.rows[0]),token=jwt.sign({id:user.id,email:user.email,role:user.role},JWT_SECRET,{expiresIn:"7d"});res.json({token,user})}catch{res.status(500).json({error:"Sign-in is temporarily unavailable."})}});
app.get("/api/auth/me",auth,async(req,res)=>{const q=await pool.query("SELECT * FROM users WHERE id=$1",[req.user.id]);if(!q.rowCount)return res.status(401).json({error:"Account not found."});res.json({user:cleanUser(q.rows[0])})});

const adminResetRequestLimiter=rateLimit({windowMs:15*60*1000,limit:3,standardHeaders:true,legacyHeaders:false});
const adminResetConfirmLimiter=rateLimit({windowMs:15*60*1000,limit:5,standardHeaders:true,legacyHeaders:false});
app.post("/api/admin/password-reset/request",adminResetRequestLimiter,async(req,res)=>{
 const email=safe(req.body.email,180).toLowerCase();
 if(!email.includes("@"))return res.status(400).json({error:"Enter your administrator Gmail address."});
 const generic={message:"If this email belongs to an administrator account, a reset code will be sent shortly."};
 if(email!==ADMIN_PASSWORD_RESET_EMAIL)return res.json(generic);
 try{
  const found=await pool.query("SELECT id,email,full_name FROM users WHERE email=$1 AND role='admin'",[email]);
  if(!found.rowCount)return res.json(generic);
  if(!process.env.SMTP_USER||!process.env.SMTP_APP_PASSWORD)return res.status(503).json({error:"Gmail delivery is not configured yet. The platform owner must add the Gmail SMTP credentials in the API service environment."});
  const user=found.rows[0],code=String(randomInt(0,1000000)).padStart(6,"0"),hash=createHash("sha256").update(code).digest("hex");
  const transporter=nodemailer.createTransport({service:"gmail",auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_APP_PASSWORD}});
  await pool.query("UPDATE admin_password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL",[user.id]);
  await pool.query("INSERT INTO admin_password_resets(user_id,code_hash,expires_at) VALUES($1,$2,now()+interval '10 minutes')",[user.id,hash]);
  try{
   await transporter.verify();
   await transporter.sendMail({from:"Campus Support <"+process.env.SMTP_USER+">",to:user.email,subject:"Your UNILORIN STUDENT CONNECT admin password reset code",text:"Hello "+user.full_name+",\n\nYour administrator password reset code is: "+code+"\n\nIt expires in 10 minutes. If you did not request this, ignore this email. Never share this code.\n\nUNILORIN STUDENT CONNECT",html:"<p>Hello "+String(user.full_name).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]))+",</p><p>Your administrator password reset code is:</p><p style=\"font-size:28px;font-weight:bold;letter-spacing:6px\">"+code+"</p><p>This code expires in 10 minutes. If you did not request it, ignore this email. Never share this code.</p><p>UNILORIN STUDENT CONNECT</p>"});
  }catch(error){
   await pool.query("UPDATE admin_password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL",[user.id]);
   console.error("Admin reset email delivery failed:",error?.code||"SMTP_ERROR");
   return res.status(502).json({error:"Gmail could not send the reset code. Check the Gmail SMTP settings and try again."});
  }
  res.json(generic);
 }catch{res.status(500).json({error:"Unable to process the password-reset request right now."})}
});
app.post("/api/admin/password-reset/confirm",adminResetConfirmLimiter,async(req,res)=>{
 const email=safe(req.body.email,180).toLowerCase(),code=safe(req.body.code,6),password=String(req.body.newPassword||"");
 if(!email.includes("@")||!/^[0-9]{6}$/.test(code)||password.length<10)return res.status(400).json({error:"Enter your Gmail, the 6-digit code and a new password of at least 10 characters."});
 if(email!==ADMIN_PASSWORD_RESET_EMAIL)return res.status(400).json({error:"The code is invalid or expired. Request a new code."});
 try{
  const user=await pool.query("SELECT id FROM users WHERE email=$1 AND role='admin'",[email]);
  if(!user.rowCount)return res.status(400).json({error:"The code is invalid or expired. Request a new code."});
  const hash=createHash("sha256").update(code).digest("hex");
  const client=await pool.connect();
  try{
   await client.query("BEGIN");
   const reset=await client.query("SELECT id FROM admin_password_resets WHERE user_id=$1 AND code_hash=$2 AND used_at IS NULL AND expires_at>now() ORDER BY created_at DESC LIMIT 1 FOR UPDATE",[user.rows[0].id,hash]);
   if(!reset.rowCount){await client.query("ROLLBACK");return res.status(400).json({error:"The code is invalid or expired. Request a new code."})}
   const passwordHash=await bcrypt.hash(password,12);
   await client.query("UPDATE users SET password_hash=$1 WHERE id=$2",[passwordHash,user.rows[0].id]);
   await client.query("UPDATE admin_password_resets SET used_at=now() WHERE user_id=$1 AND used_at IS NULL",[user.rows[0].id]);
   await client.query("COMMIT");
   res.json({message:"Administrator password updated. You can now sign in with your new password."});
  }catch(e){await client.query("ROLLBACK");throw e}finally{client.release()}
 }catch{res.status(500).json({error:"Unable to reset the administrator password right now."})}
});

app.post("/api/admin/bootstrap",async(req,res)=>{const supplied=String(req.headers["x-admin-setup-token"]||"");if(!process.env.ADMIN_BOOTSTRAP_TOKEN||supplied!==process.env.ADMIN_BOOTSTRAP_TOKEN)return res.status(403).json({error:"Invalid administrator setup token."});const email=safe(req.body.email,180).toLowerCase();if(!email.includes("@"))return res.status(400).json({error:"Enter the email address of your registered account."});const client=await pool.connect();try{await client.query("BEGIN");const used=await client.query("UPDATE app_settings SET value='true' WHERE key='admin_bootstrap_used' AND value='false' RETURNING key");if(!used.rowCount){await client.query("ROLLBACK");return res.status(409).json({error:"Administrator setup token has already been used."})}const q=await client.query("UPDATE users SET role='admin' WHERE email=$1 RETURNING id,email,full_name,faculty,department,level,role",[email]);if(!q.rowCount){await client.query("ROLLBACK");return res.status(404).json({error:"Register an account with this email before administrator setup."})}await client.query("COMMIT");res.json({message:"Administrator role enabled. The setup token is now consumed.",user:cleanUser(q.rows[0])})}catch{await client.query("ROLLBACK");res.status(500).json({error:"Administrator setup failed. Please retry."})}finally{client.release()}});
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
app.post("/api/bookings",auth,async(req,res)=>{await releaseExpiredHolds();const type=safe(req.body.serviceType,20),itemId=safe(req.body.itemId,50),qty=Math.max(1,Math.min(5,Number(req.body.quantity)||1));if(!['transport','hostel'].includes(type)||!itemId)return res.status(400).json({error:"Choose a valid listing."});const client=await pool.connect();try{await client.query("BEGIN");let item,providerId,amount;if(type==='transport'){const r=await client.query("SELECT id,provider_id,fare_kobo,seats_remaining FROM transport_trips WHERE id=$1 AND active=true FOR UPDATE",[itemId]);item=r.rows[0];if(!item||item.seats_remaining<qty)throw Object.assign(new Error("Not enough seats are available."),{status:409});await client.query("UPDATE transport_trips SET seats_remaining=seats_remaining-$1 WHERE id=$2",[qty,itemId]);providerId=item.provider_id;amount=item.fare_kobo*qty}else{const r=await client.query("SELECT id,provider_id,price_kobo,beds_available FROM hostel_rooms WHERE id=$1 AND active=true FOR UPDATE",[itemId]);item=r.rows[0];if(!item||item.beds_available<qty)throw Object.assign(new Error("Not enough beds are available."),{status:409});await client.query("UPDATE hostel_rooms SET beds_available=beds_available-$1 WHERE id=$2",[qty,itemId]);providerId=item.provider_id;amount=item.price_kobo*qty}const commission=Math.round(amount*0.05),due=amount-commission;const b=await client.query("INSERT INTO bookings(user_id,provider_id,service_type,trip_id,room_id,quantity,amount_kobo,commission_kobo,provider_due_kobo,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+interval '15 minutes') RETURNING id,service_type,amount_kobo,commission_kobo,provider_due_kobo,payment_status,booking_status,expires_at,created_at",[req.user.id,providerId,type,type==='transport'?itemId:null,type==='hostel'?itemId:null,qty,amount,commission,due]);await client.query("COMMIT");res.status(201).json({booking:b.rows[0],message:"A 15-minute reservation hold has been created. Complete payment before it expires."})}catch(e){await client.query("ROLLBACK");res.status(e.status||500).json({error:e.status?e.message:"Unable to create reservation."})}finally{client.release()}});

app.post("/api/payments/paystack/initialize",auth,async(req,res)=>{
 if(!process.env.PAYSTACK_SECRET_KEY)return res.status(503).json({error:"Paystack is not configured yet. No payment has been taken."});
 const id=safe(req.body.bookingId,50);
 const r=await pool.query("SELECT b.id,b.amount_kobo,b.payment_status,b.booking_status,b.expires_at,u.email FROM bookings b JOIN users u ON u.id=b.user_id WHERE b.id=$1 AND b.user_id=$2",[id,req.user.id]);
 if(!r.rowCount)return res.status(404).json({error:"Booking not found."});
 const b=r.rows[0];
 if(b.payment_status!=="pending"||b.booking_status!=="awaiting_payment"||!b.expires_at||new Date(b.expires_at).getTime()<=Date.now())return res.status(409).json({error:"This reservation hold has expired. Please make a new booking."});
 const reference=b.id+"-"+randomUUID();
 const callback=process.env.PAYSTACK_CALLBACK_URL||"https://tobi-world-wide-campus.onrender.com/?payment=paystack";
 try{
  const response=await fetch("https://api.paystack.co/transaction/initialize",{method:"POST",headers:{Authorization:"Bearer "+process.env.PAYSTACK_SECRET_KEY,"Content-Type":"application/json"},body:JSON.stringify({email:b.email,amount:b.amount_kobo,reference,callback_url:callback,metadata:{bookingId:b.id,service:"UNILORIN STUDENT CONNECT"}})});
  const data=await response.json();
  if(!response.ok||!data.status)return res.status(502).json({error:data.message||"Paystack could not initialise this payment."});
  await pool.query("UPDATE bookings SET payment_reference=$1 WHERE id=$2 AND payment_status='pending' AND booking_status='awaiting_payment'",[reference,b.id]);
  res.json({authorizationUrl:data.data.authorization_url,reference,expiresAt:b.expires_at});
 }catch{return res.status(502).json({error:"Unable to connect to Paystack. Please try again."})}
});
app.post("/api/payments/paystack/verify",auth,async(req,res)=>{
 if(!process.env.PAYSTACK_SECRET_KEY)return res.status(503).json({error:"Paystack is not configured yet."});
 const reference=safe(req.body.reference,180);
 const owner=await pool.query("SELECT id FROM bookings WHERE payment_reference=$1 AND user_id=$2",[reference,req.user.id]);
 if(!owner.rowCount)return res.status(404).json({error:"Payment reference not found."});
 try{
  const result=await settlePaystackReference(reference);
  if(result.refundRequired)return res.status(409).json({error:"Payment arrived after the reservation expired. The booking was not confirmed; a refund is required.",refundRequired:true});
  if(!result.verified)return res.status(402).json({error:"Payment has not been verified as successful."});
  res.json({message:"Payment verified and booking confirmed.",bookingId:result.bookingId,bookingStatus:result.bookingStatus});
 }catch{return res.status(502).json({error:"Payment verification is temporarily unavailable."})}
});
app.post("/api/payments/paystack/webhook",async(req,res)=>{
 const secret=process.env.PAYSTACK_SECRET_KEY,signature=req.headers["x-paystack-signature"];
 if(!secret||!signature||!req.rawBody)return res.sendStatus(401);
 const expected=createHmac("sha512",secret).update(req.rawBody).digest("hex");
 const a=Buffer.from(String(signature)),b=Buffer.from(expected);
 if(a.length!==b.length||!timingSafeEqual(a,b))return res.sendStatus(401);
 const event=req.body;
 if(event?.event==="charge.success"&&event?.data?.reference){
  try{await settlePaystackReference(safe(event.data.reference,180))}catch(e){console.error("Paystack webhook processing failed",e)}
 }
 res.sendStatus(200);
});

app.post("/api/transport/delays",auth,async(req,res)=>{const route=safe(req.body.route,180),details=safe(req.body.details,1000);if(!route||!details)return res.status(400).json({error:"Enter the affected route and a short description."});const r=await pool.query("INSERT INTO transport_delay_reports(user_id,route,details) VALUES($1,$2,$3) RETURNING id,route,details,status,created_at",[req.user.id,route,details]);res.status(201).json({report:r.rows[0],message:"Delay report submitted."})});
app.get("/api/admin/transport/delays",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT d.id,d.route,d.details,d.status,d.created_at,u.full_name FROM transport_delay_reports d JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 100");res.json({reports:r.rows})});
app.get("/api/bookings/mine",auth,async(req,res)=>{const r=await pool.query("SELECT id,service_type,quantity,amount_kobo,commission_kobo,provider_due_kobo,payment_status,booking_status,created_at FROM bookings WHERE user_id=$1 ORDER BY created_at DESC LIMIT 100",[req.user.id]);res.json({bookings:r.rows})});
app.get("/api/admin/bookings",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT b.id,b.service_type,b.amount_kobo,b.commission_kobo,b.provider_due_kobo,b.payment_status,b.booking_status,b.created_at,u.full_name,p.name AS provider_name FROM bookings b JOIN users u ON u.id=b.user_id JOIN providers p ON p.id=b.provider_id ORDER BY b.created_at DESC LIMIT 200");res.json({bookings:r.rows})});
app.get("/api/admin/providers",auth,admin,async(_req,res)=>{const r=await pool.query("SELECT id,name,provider_type,phone,approved,created_at FROM providers ORDER BY created_at DESC LIMIT 200");res.json({providers:r.rows})});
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
app.use((err,_req,res,_next)=>{console.error(err);res.status(500).json({error:"An unexpected server error occurred."})});
app.listen(PORT,"0.0.0.0",()=>console.log("Campus API listening on "+PORT));
