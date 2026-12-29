import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import pg from "pg";
import { randomUUID } from "node:crypto";

const app=express(),{Pool}=pg;
const PORT=process.env.PORT||10000;
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.NODE_ENV==="production"?{rejectUnauthorized:false}:false});
const JWT_SECRET=process.env.JWT_SECRET;
if(!JWT_SECRET) throw new Error("JWT_SECRET is required");
app.use(helmet({crossOriginResourcePolicy:{policy:"cross-origin"}}));
app.use(cors({origin:process.env.CORS_ORIGIN?.split(",")||true}));
app.use(express.json({limit:"1mb"}));
app.use("/api",rateLimit({windowMs:15*60*1000,limit:180,standardHeaders:true,legacyHeaders:false}));
app.use("/api/auth",rateLimit({windowMs:15*60*1000,limit:20,standardHeaders:true,legacyHeaders:false}));
const schema=`
CREATE TABLE IF NOT EXISTS users(id UUID PRIMARY KEY,email TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,full_name TEXT NOT NULL,faculty TEXT NOT NULL,department TEXT NOT NULL,level TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('student','admin')),created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS resources(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),course_code TEXT NOT NULL,title TEXT NOT NULL,level TEXT NOT NULL,resource_type TEXT NOT NULL,description TEXT DEFAULT '',file_url TEXT NOT NULL,source_label TEXT DEFAULT '',approved BOOLEAN NOT NULL DEFAULT false,uploaded_by UUID REFERENCES users(id),created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS announcements(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),title TEXT NOT NULL,body TEXT NOT NULL,source_url TEXT DEFAULT '',source_label TEXT DEFAULT '',published BOOLEAN NOT NULL DEFAULT false,created_by UUID REFERENCES users(id),created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tutor_logs(id UUID PRIMARY KEY DEFAULT gen_random_uuid(),user_id UUID REFERENCES users(id),question TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS app_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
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
CREATE INDEX IF NOT EXISTS opportunities_public_idx ON opportunities(published,deadline,created_at DESC);
INSERT INTO app_settings(key,value) VALUES('admin_bootstrap_used','false') ON CONFLICT(key) DO NOTHING;
CREATE INDEX IF NOT EXISTS resources_search_idx ON resources(course_code,level,approved);
CREATE INDEX IF NOT EXISTS announcements_published_idx ON announcements(published,created_at DESC);
INSERT INTO resources(course_code,title,level,resource_type,description,file_url,source_label,approved)
SELECT 'FSS-COURSE-OUTLINE','Faculty of Social Sciences official course outline','All levels','Study guide','Official faculty course outline. Confirm current course registration, codes and credit units with your department and student portal.','https://css.socialsciences.unilorin.edu.ng/wp-content/uploads/sites/179/2026/10/FSS-COURSE-OUTLINE.pdf','University of Ilorin · Faculty of Social Sciences',true
WHERE NOT EXISTS (SELECT 1 FROM resources WHERE course_code='FSS-COURSE-OUTLINE' AND title='Faculty of Social Sciences official course outline');`;
await pool.query("CREATE EXTENSION IF NOT EXISTS pgcrypto");
await pool.query(schema);
const cleanUser=u=>({id:u.id,email:u.email,fullName:u.full_name,faculty:u.faculty,department:u.department,level:u.level,role:u.role});
function auth(req,res,next){try{const h=req.headers.authorization||"";const token=h.startsWith("Bearer ")?h.slice(7):"";req.user=jwt.verify(token,JWT_SECRET);next()}catch{return res.status(401).json({error:"Please sign in to continue."})}}
function admin(req,res,next){if(req.user?.role!=="admin")return res.status(403).json({error:"Administrator access required."});next()}
const safe=(s,max=180)=>typeof s==="string"?s.trim().slice(0,max):"";
app.get("/healthz",async(_req,res)=>{try{await pool.query("SELECT 1");res.json({ok:true,service:"TOBI WORLD WIDE CAMPUS API"})}catch{res.status(503).json({ok:false})}});
app.post("/api/auth/register",async(req,res)=>{try{const fullName=safe(req.body.fullName,100),email=safe(req.body.email,180).toLowerCase(),password=String(req.body.password||""),faculty=safe(req.body.faculty,120),department=safe(req.body.department,120),level=safe(req.body.level,30);if(!fullName||!email.includes("@")||password.length<10||!faculty||!department||!level)return res.status(400).json({error:"Complete all fields. Password must be at least 10 characters."});const hash=await bcrypt.hash(password,12);const q=await pool.query("INSERT INTO users(email,password_hash,full_name,faculty,department,level) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[email,hash,fullName,faculty,department,level]);const user=cleanUser(q.rows[0]),token=jwt.sign({id:user.id,email:user.email,role:user.role},JWT_SECRET,{expiresIn:"7d"});res.status(201).json({token,user})}catch(e){res.status(e.code==="23505"?409:500).json({error:e.code==="23505"?"An account with this email already exists.":"Unable to create account right now."})}});
app.post("/api/auth/login",async(req,res)=>{try{const email=safe(req.body.email,180).toLowerCase(),password=String(req.body.password||"");const q=await pool.query("SELECT * FROM users WHERE email=$1",[email]);if(!q.rowCount||!await bcrypt.compare(password,q.rows[0].password_hash))return res.status(401).json({error:"Email or password is incorrect."});const user=cleanUser(q.rows[0]),token=jwt.sign({id:user.id,email:user.email,role:user.role},JWT_SECRET,{expiresIn:"7d"});res.json({token,user})}catch{res.status(500).json({error:"Sign-in is temporarily unavailable."})}});
app.get("/api/auth/me",auth,async(req,res)=>{const q=await pool.query("SELECT * FROM users WHERE id=$1",[req.user.id]);if(!q.rowCount)return res.status(401).json({error:"Account not found."});res.json({user:cleanUser(q.rows[0])})});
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
 if(!title||!allowed.includes(category)||!organisation||!summary||!/^https:\/\//i.test(url)||!/^https:\/\//i.test(source)|| (deadline&&!/^\\d{4}-\\d{2}-\\d{2}$/.test(deadline))) return res.status(400).json({error:"Complete the required fields and provide secure HTTPS application and source links."});
 const r=await pool.query("INSERT INTO opportunities(title,category,organisation,summary,eligibility,deadline,application_url,source_url,source_label,published,created_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10) RETURNING id,title",[title,category,organisation,summary,eligibility,deadline||null,url,source,safe(b.sourceLabel,180),req.user.id]);
 res.status(201).json({opportunity:r.rows[0]});
});
app.get("/api/announcements",async(_req,res)=>{const r=await pool.query("SELECT id,title,body,source_url,source_label,created_at FROM announcements WHERE published=true ORDER BY created_at DESC LIMIT 50");res.json({announcements:r.rows})});
app.post("/api/admin/announcements",auth,admin,async(req,res)=>{const title=safe(req.body.title,180),body=safe(req.body.body,4000),url=safe(req.body.sourceUrl,1000);if(!title||!body)return res.status(400).json({error:"Title and announcement text are required."});const r=await pool.query("INSERT INTO announcements(title,body,source_url,source_label,published,created_by) VALUES($1,$2,$3,$4,true,$5) RETURNING *",[title,body,url,safe(req.body.sourceLabel,180),req.user.id]);res.status(201).json({announcement:r.rows[0]})});
app.get("/api/admin/overview",auth,admin,async(_req,res)=>{const [users,resources,news,opportunities]=await Promise.all([pool.query("SELECT count(*)::int AS count FROM users"),pool.query("SELECT count(*)::int AS count FROM resources"),pool.query("SELECT count(*)::int AS count FROM announcements"),pool.query("SELECT count(*)::int AS count FROM opportunities")]);res.json({users:users.rows[0].count,resources:resources.rows[0].count,announcements:news.rows[0].count,opportunities:opportunities.rows[0].count})});
app.post("/api/tutor",auth,async(req,res)=>{const question=safe(req.body.question,5000);if(question.length<3)return res.status(400).json({error:"Enter a question for the tutor."});if(!process.env.OPENAI_API_KEY)return res.status(503).json({error:"AI tutor is not activated yet. The platform owner must configure an AI API key."});try{await pool.query("INSERT INTO tutor_logs(user_id,question) VALUES($1,$2)",[req.user.id,question]);const response=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{"Authorization":"Bearer "+process.env.OPENAI_API_KEY,"Content-Type":"application/json"},body:JSON.stringify({model:process.env.OPENAI_MODEL||"gpt-4.1-mini",instructions:"You are the TOBI WORLD WIDE CAMPUS academic tutor. Explain clearly, teach step by step, encourage academic integrity, and never invent university policies, references or results. If uncertain, say so.",input:question,max_output_tokens:900})});const data=await response.json();if(!response.ok)throw new Error(data.error?.message||"AI provider error");const answer=data.output?.flatMap(x=>x.content||[]).filter(x=>x.type==="output_text").map(x=>x.text).join("\n")||"I could not produce an answer. Please try again.";res.json({answer})}catch(e){res.status(502).json({error:"The AI tutor could not respond. Please try again later."})}});
app.use((err,_req,res,_next)=>{console.error(err);res.status(500).json({error:"An unexpected server error occurred."})});
app.listen(PORT,"0.0.0.0",()=>console.log("Campus API listening on "+PORT));
