import {operations} from './operations.js';
import 'dotenv/config';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import express from 'express';
import pg from 'pg';
import ExcelJS from 'exceljs';
import {rateLimit} from 'express-rate-limit';
import {randomBytes,createHash,createHmac,timingSafeEqual} from 'node:crypto';
const app=express(), pool=new pg.Pool({connectionString:process.env.DATABASE_URL});
const q=async(sql,args=[]) => (await pool.query(sql,args)).rows;
const roles={admin:'BA',student:'MAHASISWA',dosen:'DOSEN',kaprodi:'KAPRODI'};
const hash=t=>createHash('sha256').update(t).digest('hex');
// Persistent, revocable sessions shared by all Vercel instances.
let sessionReady;
function ensureSessions(){return sessionReady ||= pool.query(`CREATE TABLE IF NOT EXISTS exora_web_sessions (token_hash text PRIMARY KEY, uid bigint NOT NULL, role text NOT NULL, expires_at timestamptz NOT NULL, telegram_id bigint)` ).catch(e=>{sessionReady=null;throw e;});}
app.set('trust proxy', 1); // Vercel reverse proxy
app.use(express.json({limit:'2mb'}));
const publicDir=path.join(path.dirname(fileURLToPath(import.meta.url)),'public');
app.use(express.static(publicDir,{setHeaders(res,file){if(file.endsWith('.html'))res.setHeader('Cache-Control','no-store');}}));
app.get(['/health','/api/health'],async(req,res)=>{try{await q('SELECT 1');res.json({ok:true});}catch{res.status(503).json({ok:false});}});
const fail=(message)=>{throw new Error(message)};
async function profile(id,role){
 const r=roles[role]; if(!r)fail('Role tidak valid.');
 const join=role==='admin'?'JOIN biro_akademik p ON p.user_id=u.id':role==='student'?'JOIN mahasiswa p ON p.user_id=u.id JOIN program_studi ps ON ps.id=p.prodi_id':'JOIN dosen p ON p.user_id=u.id JOIN program_studi ps ON ps.id=p.prodi_id';
 const active=role==='student'?"p.status='AKTIF'":'p.is_active';
 const extra=role==='kaprodi'?" AND EXISTS(SELECT 1 FROM kaprodi k WHERE k.dosen_id=p.id AND k.prodi_id=p.prodi_id AND k.is_active AND k.tanggal_mulai<=CURRENT_DATE AND (k.tanggal_selesai IS NULL OR k.tanggal_selesai>=CURRENT_DATE))":'';
 const rows=await q(`SELECT u.id AS uid,u.username AS id,p.nama_lengkap AS nama,${role==='admin'?"'' AS prodi, NULL::bigint AS prodi_id":'ps.kode_prodi AS prodi,ps.id AS prodi_id'},p.id AS pid FROM users u ${join} JOIN user_roles ur ON ur.user_id=u.id JOIN roles r ON r.id=ur.role_id WHERE u.id=$1 AND r.kode_role=$2 AND u.is_active AND ${active} ${role==='admin'?'':'AND ps.is_active'} ${extra}`,[id,r]);
 if(!rows.length)fail('Akun tidak aktif atau sesi login berakhir.');return {...rows[0],role};
}
const publicProfile=({id,nama,prodi,role})=>({id,nama,prodi,role});
function scope(u,alias='j'){
 if(u.role==='admin')return 'TRUE';
 if(u.role==='student')return `EXISTS(SELECT 1 FROM peserta_ujian pe WHERE pe.jadwal_ujian_id=${alias}.id AND pe.mahasiswa_id=$1 AND pe.is_active)`;
 if(u.role==='kaprodi')return `EXISTS(SELECT 1 FROM mata_kuliah mk WHERE mk.id=${alias}.mata_kuliah_id AND mk.prodi_id=$1)`;
 return `EXISTS(SELECT 1 FROM dosen_pengampu dp WHERE dp.dosen_id=$1 AND dp.mata_kuliah_id=${alias}.mata_kuliah_id AND dp.generasi_id=${alias}.generasi_id AND dp.is_active)`;
}
const args=u=>u.role==='admin'?[]:[u.role==='kaprodi'?u.prodi_id:u.pid];
const ops=operations(pool,roles,fail,scope,args);
async function dashboard(u){
 const a=args(u), where=scope(u), own=u.role==='student'?' AND pe.mahasiswa_id=$1':'';
 const [exams, courses, prodis, participants, students, staff, heads, answerMarkers, bankRows]=await Promise.all([
  q(`SELECT j.id::text AS "ID_Ujian",m.id::text AS "Kode_Matkul",to_char(j.waktu_mulai AT TIME ZONE 'Asia/Jakarta','YYYY-MM-DD') AS "Tanggal_Buka",to_char(j.waktu_mulai AT TIME ZONE 'Asia/Jakarta','HH24:MI') AS "Jam_Buka",to_char(j.waktu_selesai AT TIME ZONE 'Asia/Jakarta','YYYY-MM-DD') AS "Tanggal_Tutup",to_char(j.waktu_selesai AT TIME ZONE 'Asia/Jakarta','HH24:MI') AS "Jam_Tutup",j.durasi_menit AS "Durasi_Menit",CASE WHEN j.is_active AND j.status='PUBLISHED' THEN 'AKTIF' ELSE 'NONAKTIF' END AS "Status",(SELECT count(*)::int FROM soal_ujian s WHERE s.jadwal_ujian_id=j.id) AS count,(SELECT string_agg(DISTINCT d.nama_lengkap, ', ' ORDER BY d.nama_lengkap) FROM dosen_pengampu dp JOIN dosen d ON d.id=dp.dosen_id WHERE dp.mata_kuliah_id=j.mata_kuliah_id AND dp.generasi_id=j.generasi_id AND dp.is_active) AS "Nama_Dosen" FROM jadwal_ujian j JOIN mata_kuliah m ON m.id=j.mata_kuliah_id WHERE ${where} ${u.role==='student'?"AND j.status='PUBLISHED' AND j.is_active":''}`,a),
  q(`SELECT m.id::text AS "Kode_Matkul",m.kode_mata_kuliah AS "Kode_Asli",m.nama_mata_kuliah AS "Nama_Matkul",p.kode_prodi AS "Kode_Prodi",CASE WHEN m.is_active THEN 'AKTIF' ELSE 'NONAKTIF' END AS "Status",ARRAY(SELECT d.nip FROM dosen_pengampu dp JOIN dosen d ON d.id=dp.dosen_id WHERE dp.mata_kuliah_id=m.id AND dp.is_active) AS "NIP_Dosen_List",(SELECT string_agg(DISTINCT d.nama_lengkap, ', ' ORDER BY d.nama_lengkap) FROM dosen_pengampu dp JOIN dosen d ON d.id=dp.dosen_id WHERE dp.mata_kuliah_id=m.id AND dp.is_active) AS "Nama_Dosen" FROM mata_kuliah m JOIN program_studi p ON p.id=m.prodi_id WHERE ${u.role==='admin'?'TRUE':u.role==='kaprodi'?'m.prodi_id=$1':u.role==='dosen'?'EXISTS(SELECT 1 FROM dosen_pengampu dp WHERE dp.mata_kuliah_id=m.id AND dp.dosen_id=$1 AND dp.is_active)':'EXISTS(SELECT 1 FROM peserta_mata_kuliah pm WHERE pm.mata_kuliah_id=m.id AND pm.mahasiswa_id=$1 AND pm.is_active)'}`,a),
  q(`SELECT kode_prodi AS "Kode_Prodi",nama_prodi AS "Nama_Prodi",CASE WHEN is_active THEN 'AKTIF' ELSE 'NONAKTIF' END AS "Status" FROM program_studi ${u.role==='admin'?'':'WHERE kode_prodi=$1'}`,u.role==='admin'?[]:[u.prodi]),
  q(`SELECT pe.id::text AS "ID_Sesi",m.nim AS "NIM",pe.jadwal_ujian_id::text AS "ID_Ujian",CASE WHEN pe.status='SEDANG_MENGERJAKAN' THEN 'MENGERJAKAN' ELSE pe.status END AS "Status",pe.batas_waktu AS "Batas_Waktu",(SELECT count(*)::int FROM soal_ujian s WHERE s.jadwal_ujian_id=j.id) AS "Jumlah_Soal",m.nama_lengkap AS "Nama",ps.kode_prodi AS "Kode_Prodi",n.nilai_pg AS "Nilai_PG",n.nilai_esai AS "Nilai_Esai",n.nilai_akhir AS "Nilai_Akhir",n.status_penilaian AS "Status_Penilaian" FROM peserta_ujian pe JOIN jadwal_ujian j ON j.id=pe.jadwal_ujian_id JOIN mahasiswa m ON m.id=pe.mahasiswa_id JOIN program_studi ps ON ps.id=m.prodi_id LEFT JOIN nilai_ujian n ON n.peserta_ujian_id=pe.id WHERE pe.is_active AND pe.status<>'BELUM_MULAI' AND ${where}${own}`,a),
  u.role==='admin'?q(`SELECT m.nim AS "NIM",m.nama_lengkap AS "Nama",p.kode_prodi AS "Kode_Prodi",g.nomor_generasi AS "Generasi",m.status AS "Status" FROM mahasiswa m JOIN program_studi p ON p.id=m.prodi_id JOIN generasi g ON g.id=m.generasi_id`):null,
  u.role==='admin'?q(`SELECT d.nip AS "NIP",d.nama_lengkap AS "Nama",p.kode_prodi AS "Kode_Prodi",CASE WHEN d.is_active THEN 'AKTIF' ELSE 'NONAKTIF' END AS "Status" FROM dosen d JOIN program_studi p ON p.id=d.prodi_id`):[],
  u.role==='admin'?q(`SELECT d.nip AS "NIP",d.nama_lengkap AS "Nama",p.kode_prodi AS "Kode_Prodi",CASE WHEN k.is_active THEN 'AKTIF' ELSE 'NONAKTIF' END AS "Status" FROM kaprodi k JOIN dosen d ON d.id=k.dosen_id JOIN program_studi p ON p.id=k.prodi_id`):[],
  u.role==='admin'?q(`SELECT DISTINCT a.peserta_ujian_id::text AS "ID_Sesi",a.soal_ujian_id::text AS "ID_Soal",'1' AS "Jawaban" FROM jawaban_mahasiswa a JOIN peserta_ujian pe ON pe.id=a.peserta_ujian_id JOIN soal_ujian s ON s.id=a.soal_ujian_id AND s.jadwal_ujian_id=pe.jadwal_ujian_id WHERE pe.is_active AND pe.status<>'BELUM_MULAI' AND (a.pilihan_jawaban_ujian_id IS NOT NULL OR COALESCE(a.jawaban_esai,'') ~ '[^[:space:]]')`,[]):[],
  u.role==='admin'?ops.bankRows(q):[]
 ]);
 const results=participants.filter(x=>x.Status_Penilaian).map(x=>({...x,Status:x.Status_Penilaian}));
 if(u.role==='student')return {serverNow:Date.now(),prodi:prodis[0],courses,exams,sessions:participants,results,answers:[]};
 return {'Program Studi':prodis,'Mata Kuliah':courses,'Jadwal UAS':exams,'Sesi Ujian':participants,'Hasil Ujian':results,'Akun Mahasiswa':students??[...new Map(participants.map(x=>[x.NIM,{NIM:x.NIM,Nama:x.Nama,Kode_Prodi:x.Kode_Prodi}])).values()],'Akun Dosen':staff,'Akun Kaprodi':heads,'Bank Soal':bankRows,'Jawaban Mahasiswa':answerMarkers};
}
function telegramId(init){
 if(!process.env.BOT_TOKEN)fail('BOT_TOKEN belum dikonfigurasi.');
 const p=new URLSearchParams(init), given=p.get('hash');p.delete('hash');
 const check=[...p].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>`${k}=${v}`).join('\n');
 const key=createHmac('sha256','WebAppData').update(process.env.BOT_TOKEN).digest();
 const expected=createHmac('sha256',key).update(check).digest('hex');
 if(!given||! /^[a-f0-9]{64}$/.test(given)||!timingSafeEqual(Buffer.from(given,'hex'),Buffer.from(expected,'hex')))fail('Identitas Telegram tidak valid.');
 const age=Date.now()/1000-Number(p.get('auth_date'));if(!Number.isFinite(age)||age< -60||age>86400)fail('Buka ulang Mini App Telegram.');
 const id=JSON.parse(p.get('user')).id;if(!Number.isSafeInteger(id))fail('Identitas Telegram tidak valid.');return id;
}
async function exportRecap(u,p){
 if(u.role==='student')fail('Akses ditolak.');
 if(!Array.isArray(p.ids)||!p.ids.length||p.ids.length>20000||p.ids.some(x=>!/^\d{1,18}$/.test(String(x))))fail('Data filter tidak valid.');
 const a=args(u);a.push([...new Set(p.ids.map(String))]);
 const rows=await q(`SELECT v.* FROM v_rekap_nilai_ujian v JOIN jadwal_ujian j ON j.id=v.jadwal_ujian_id WHERE ${scope(u)} AND v.peserta_ujian_id=ANY($${a.length}::bigint[]) AND v.status_ujian IN ('SUDAH_MENGUMPULKAN','WAKTU_HABIS') ORDER BY v.nama_prodi,v.nama_mata_kuliah,v.nama_lengkap`,a);
 if(rows.length!==a.at(-1).length)fail('Data berubah atau akses tidak diizinkan. Perbarui rekap.');
 const wb=new ExcelJS.Workbook(), ws=wb.addWorksheet('Rekap Nilai');
 ws.columns=[['No.',7],['Nama mahasiswa',36],['NIM',20],['Program studi',32],['Mata kuliah',36],['Generasi',12],['Nilai PG',14],['Nilai Esai',14],['Nilai akhir',14],['Status',22]].map(([header,width])=>({header,width}));
 rows.forEach((r,i)=>ws.addRow([i+1,r.nama_lengkap,String(r.nim),r.nama_prodi,r.nama_mata_kuliah,r.nomor_generasi,...[r.nilai_pg,r.nilai_esai,r.nilai_akhir].map(x=>x==null?null:Number(x)),r.status_penilaian==='SUDAH_DINILAI'?'Sudah dinilai':'Belum dinilai']));
 ws.getRow(1).font={bold:true,color:{argb:'FFFFFFFF'}};ws.getRow(1).fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF2758A5'}};ws.views=[{state:'frozen',ySplit:1}];ws.autoFilter='A1:J1';[7,8,9].forEach(i=>ws.getColumn(i).numFmt='0.00');
 const fileName=`Rekap-Nilai-${u.role}.xlsx`, buffer=Buffer.from(await wb.xlsx.writeBuffer());
 if(p.initData){const chat=telegramId(p.initData);if(u.telegramId!==chat)fail('Sesi Telegram berbeda. Masuk kembali.');const form=new FormData();form.set('chat_id',String(chat));form.set('document',new Blob([buffer]),fileName);const response=await fetch(`https://api.telegram.org/bot${process.env.BOT_TOKEN}/sendDocument`,{method:'POST',body:form});const result=await response.json();if(!result.ok)fail('Pengiriman gagal. Buka chat bot dan tekan Start.');return {sent:true};}
 return {fileName,base64:buffer.toString('base64')};
}
app.get(['/api','/api/exora'],(req,res)=>res.json({status:'success',service:'EXORA'}));
app.post(['/api','/api/exora'],rateLimit({windowMs:60000,limit:120,handler:(req,res)=>res.status(429).json({status:'error',message:'Terlalu banyak permintaan. Tunggu sebentar lalu coba lagi.'})}),async(req,res)=>{try{
 const p=req.body||{};let data;
 if(p.action==='login'){
  if(!roles[p.role]||typeof p.password!=='string'||p.password.length>72)fail('Login tidak valid.');
  const [r]=await q('SELECT id FROM users WHERE username=$1 AND is_active AND password_hash=crypt($2,password_hash)',[String(p.id),p.password]);if(!r)fail('NIP/NIM atau password salah.');
  const u=await profile(r.id,p.role), token=randomBytes(32).toString('hex');const telegramIdValue=p.initData?telegramId(p.initData):null;
  await ensureSessions();await q('DELETE FROM exora_web_sessions WHERE expires_at<=NOW()');await q('UPDATE users SET last_login=NOW() WHERE id=$1',[r.id]);await q("INSERT INTO exora_web_sessions(token_hash,uid,role,expires_at,telegram_id) VALUES($1,$2,$3,NOW()+interval '8 hours',$4)",[hash(token),r.id,p.role,telegramIdValue]);data={...publicProfile(u),token};
 }else{
  await ensureSessions();const key=hash(String(p.token||''));const [s]=await q('SELECT uid,role,telegram_id FROM exora_web_sessions WHERE token_hash=$1 AND expires_at>NOW()',[key]);if(!s)fail('Sesi login berakhir');const u={...await profile(s.uid,s.role),telegramId:s.telegram_id==null?null:Number(s.telegram_id)};
  if(p.action==='logout'){await q('DELETE FROM exora_web_sessions WHERE token_hash=$1',[key]);data={};}
  else if(p.action==='sessionInfo')data=publicProfile(u);
  else if(p.action===({admin:'adminDashboard',student:'dashboard',dosen:'gradingDashboard',kaprodi:'gradingDashboard'}[u.role]))data=await dashboard(u);
  else if(p.action==='exportRecap')data=await exportRecap(u,p);
  else data=await ops.run(u,p);
 }
 res.json({status:'success',data});
}catch(e){console.error('API error:',e.code||e.message);res.json({status:'error',message:e.code==='P0001'?e.message:e.code?'Terjadi kesalahan database ('+e.code+').':e.message});}});
app.use((err,req,res,next)=>{console.error('HTTP error:',err.code||err.name);if(res.headersSent)return next(err);res.status(err.status||500).json({status:'error',message:'Permintaan tidak dapat diproses oleh server.'});});
export default app;
if(!process.env.VERCEL && process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) app.listen(process.env.PORT||3000,'0.0.0.0');
