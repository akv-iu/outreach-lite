import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root=dirname(fileURLToPath(import.meta.url));
const port=Number(process.env.PORT||4317);
const data=process.env.OUTREACH_DATA||join(root,'data');
mkdirSync(data,{recursive:true});
const db=new DatabaseSync(join(data,'outreach.sqlite'));
db.exec(`PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, title TEXT NOT NULL, company TEXT NOT NULL, url TEXT NOT NULL, description TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS contacts(id INTEGER PRIMARY KEY, job_id INTEGER REFERENCES jobs(id) ON DELETE CASCADE, name TEXT NOT NULL, role TEXT NOT NULL, employer TEXT NOT NULL, source TEXT NOT NULL, reason TEXT NOT NULL, activity TEXT NOT NULL, email TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'Research', sent_at TEXT, followup_at TEXT, UNIQUE(job_id,source));
CREATE TABLE IF NOT EXISTS patterns(domain TEXT PRIMARY KEY, pattern TEXT NOT NULL, samples TEXT NOT NULL);`);
const statuses=['Research','Draft ready','Sent','Bounced','Replied','Out of office','Followed up','Closed'];
function clean(v,n=5000){return String(v??'').trim().slice(0,n)}
function fail(msg){throw Error(msg)}
function url(v){try{let u=new URL(v);return ['https:','http:'].includes(u.protocol)?u.href:''}catch{return ''}}
function json(res,status,value){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value))}
async function body(req){let b='';for await(const x of req){b+=x;if(b.length>200000)fail('Payload too large')}return JSON.parse(b||'{}')}
const getJob=id=>db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
const server=http.createServer(async(req,res)=>{try{
 const host=req.headers.host; if(![`127.0.0.1:${port}`,`localhost:${port}`].includes(host))return json(res,403,{error:'Local access only'});
 const p=new URL(req.url,`http://${host}`).pathname; const method=req.method;
 if(method==='GET'&&['/','/app.js','/style.css'].includes(p)){let f=p==='/'?'index.html':p.slice(1);res.writeHead(200,{'Content-Type':f.endsWith('.html')?'text/html; charset=utf-8':f.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'",'X-Content-Type-Options':'nosniff'});return res.end(readFileSync(join(root,'public',f)))}
 if(method==='GET'&&p==='/api/jobs')return json(res,200,db.prepare('SELECT * FROM jobs ORDER BY id DESC').all());
 if(method==='GET'&&p==='/api/patterns')return json(res,200,db.prepare('SELECT * FROM patterns').all());
 if(method==='GET'&&/^\/api\/jobs\/\d+\/contacts$/.test(p))return json(res,200,db.prepare('SELECT * FROM contacts WHERE job_id=? ORDER BY id').all(Number(p.split('/')[3])));
 if(method!=='POST')return json(res,404,{error:'Not found'});
 // Require same-origin JSON requests; no CORS or arbitrary browser-site requests.
 if(req.headers.origin!==`http://${host}`||!req.headers['content-type']?.startsWith('application/json'))return json(res,403,{error:'Same-origin JSON required'});
 let b=await body(req);
 if(p==='/api/jobs'){const title=clean(b.title,300),company=clean(b.company,200),description=clean(b.description,30000);if(!title||!company||!description)fail('Title, company and description required');let r=db.prepare('INSERT INTO jobs(title,company,url,description) VALUES(?,?,?,?)').run(title,company,url(b.url),description);return json(res,201,{id:Number(r.lastInsertRowid)})}
 if(/^\/api\/jobs\/\d+\/contacts$/.test(p)){let id=Number(p.split('/')[3]);if(!getJob(id))fail('Unknown job');if(!Array.isArray(b.contacts)||b.contacts.length>30)fail('Provide 1–30 contacts');const rows=b.contacts.map(c=>{let s=url(c.source);if(!s||!clean(c.name)||!clean(c.employer)||!clean(c.role)||!clean(c.reason))fail('Each contact requires name, current employer, role, source URL, and reason');return [id,clean(c.name,200),clean(c.role,300),clean(c.employer,200),s,clean(c.reason,1000),clean(c.activity,500)||'Unknown']});let stmt=db.prepare('INSERT OR IGNORE INTO contacts(job_id,name,role,employer,source,reason,activity) VALUES(?,?,?,?,?,?,?)');db.exec('BEGIN');try{for(const row of rows)stmt.run(...row);db.exec('COMMIT')}catch(e){db.exec('ROLLBACK');throw e}return json(res,200,{ok:true})}
 if(p==='/api/patterns'){let domain=clean(b.domain,200).toLowerCase(),pattern=clean(b.pattern),samples=b.samples;if(!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)||!['first.last','firstlast','flast','first','firstl'].includes(pattern)||!Array.isArray(samples)||samples.length<1||samples.length>3||samples.some(x=>!String(x).toLowerCase().endsWith('@'+domain)))fail('Provide a domain, supported pattern and 1–3 matching sample addresses');db.prepare('INSERT INTO patterns VALUES(?,?,?) ON CONFLICT(domain) DO UPDATE SET pattern=excluded.pattern,samples=excluded.samples').run(domain,pattern,JSON.stringify(samples));return json(res,200,{ok:true})}
 if(/^\/api\/contacts\/\d+$/.test(p)){let id=Number(p.split('/')[3]),old=db.prepare('SELECT * FROM contacts WHERE id=?').get(id);if(!old)fail('Unknown contact');let status=b.status??old.status;if(!statuses.includes(status))fail('Unknown status');let email=clean(b.email??old.email,254);if(email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))fail('Invalid email format');let evidence=clean(b.evidence??old.evidence,1000);let draft=clean(b.draft??old.draft,10000);let sent_at=old.sent_at,followup_at=old.followup_at;if(status==='Sent'&&!sent_at){sent_at=new Date().toISOString();followup_at=new Date(Date.now()+7*86400000).toISOString()}if(['Bounced','Replied','Out of office','Followed up','Closed'].includes(status))followup_at=null;db.prepare('UPDATE contacts SET email=?,evidence=?,draft=?,status=?,sent_at=?,followup_at=? WHERE id=?').run(email,evidence,draft,status,sent_at,followup_at,id);return json(res,200,{ok:true})}
 return json(res,404,{error:'Not found'});
 }catch(e){return json(res,400,{error:e.message})}});
server.listen(port,'127.0.0.1',()=>console.log(`Outreach Lite: http://127.0.0.1:${port}`));
