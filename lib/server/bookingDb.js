import {createHash} from 'node:crypto';
import {requestContext,httpFetch} from './http.js';
import {encryptCustomerRequest,decryptCustomerResponse,customerQuery} from './customerData.js';
// SERVER ONLY. A secret key bypasses RLS: never import this in React / pages UI.
import { getTeamBarbers } from '../../data/team.mjs';
// Requires SUPABASE_SECRET_KEY=sb_secret_... (Supabase Settings > API Keys).
const ZONE = "Europe/Budapest";
const MIN_NOTICE_MS = 2 * 60 * 60 * 1000;
const MAX_ADVANCE_DAYS = 60;

const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function localParts(timestamp) {
  const parts = Object.fromEntries(clock.formatToParts(new Date(timestamp)).map((p) => [p.type, p.value]));
  return { y: Number(parts.year), m: Number(parts.month), d: Number(parts.day), h: Number(parts.hour), min: Number(parts.minute) };
}
export function localDay(timestamp = Date.now()) {
  const p = localParts(timestamp);
  return `${p.y}-${String(p.m).padStart(2,"0")}-${String(p.d).padStart(2,"0")}`;
}
export function localToUtcMs(day, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return null;
  const [y, m, d] = day.split("-").map(Number);
  const [h, min] = time.split(":").map(Number);
  if (h > 23 || min > 59 || !Number.isFinite(Date.UTC(y,m-1,d,h,min))) return null;
  let guess = Date.UTC(y,m-1,d,h,min);
  for (let attempt = 0; attempt < 4; attempt++) {
    const p = localParts(guess);
    const delta = Date.UTC(y,m-1,d,h,min) - Date.UTC(p.y,p.m-1,p.d,p.h,p.min);
    if (delta === 0) break;
    guess += delta;
  }
  const p = localParts(guess);
  return p.y === y && p.m === m && p.d === d && p.h === h && p.min === min ? guess : null;
}

// Csak publikus, lassan változó adatok: nincs vendégadat a cache-ben.
// Az azonos kulcshoz érkező párhuzamos kéréseket egyetlen DB-lekéréssé vonjuk össze.
function createShortCache(ttlMs, maxEntries = 100) {
  const entries = new Map();
  return {
    async get(key, load) {
      const cached = entries.get(key);
      if (cached && cached.until > Date.now()) return cached.promise;
      const promise = Promise.resolve().then(load);
      entries.set(key, { until: Date.now() + ttlMs, promise });
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
      try { return await promise; }
      catch (error) {
        if (entries.get(key)?.promise === promise) entries.delete(key);
        throw error;
      }
    },
    clear() { entries.clear(); },
  };
}
const catalogCache = createShortCache(45_000);
const hoursCache = createShortCache(30_000);

function plusDays(day, n) {
  const [y,m,d] = day.split("-").map(Number);
  return new Date(Date.UTC(y,m-1,d+n)).toISOString().slice(0,10);
}
function weekday(day) { const [y,m,d] = day.split("-").map(Number); return new Date(Date.UTC(y,m-1,d)).getUTCDay(); }
function minutes(s) { const [h,m] = s.slice(0,5).split(":").map(Number); return h*60+m; }
function fmtTime(total) { return `${String(Math.floor(total/60)).padStart(2,"0")}:${String(total%60).padStart(2,"0")}`; }
function intersects(start, end, intervals) {
  return intervals.some((range) => new Date(range.starts_at).getTime() < end && new Date(range.ends_at).getTime() > start);
}

export class BookingDbError extends Error {
  constructor(status, code, message) { super(message || "Supabase error"); this.status = status; this.code = code; }
}
export function bookingConfigured() {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY?.startsWith("sb_secret_"));
}
export async function bookingDb(table, { query = {}, method = "GET", body, prefer, bearer, adminDevice } = {}) {
  if (!bookingConfigured()) throw new BookingDbError(503, "not_configured", "Missing SUPABASE_SECRET_KEY");
  const url = new URL(`/rest/v1/${table}`, process.env.SUPABASE_URL);
  for (const [key, value] of Object.entries(customerQuery(table,query))) if (value !== undefined) url.searchParams.set(key, value);
  const response = await httpFetch(url, {
    method,
    headers: {
      apikey: bearer ? process.env.SUPABASE_PUBLISHABLE_KEY : process.env.SUPABASE_SECRET_KEY,
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(bearer && adminDevice ? { 'X-Demeters-Admin-Device':adminDevice } : {}),
      "Content-Type": "application/json",
      ...(requestContext.getStore()?{'X-Request-ID':requestContext.getStore().id,'X-Demeters-Actor':requestContext.getStore().actor||'','X-Demeters-Notify':String(requestContext.getStore().notify===true)}:{}),
      ...(prefer ? { Prefer: prefer } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(encryptCustomerRequest(table,body)) }),
    cache: "no-store",
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!response.ok) throw new BookingDbError(response.status, data?.code, data?.message || `DB HTTP ${response.status}`);
  return decryptCustomerResponse(table,data);
}

// Stay below PostgREST's row cap; never mistake a truncated calendar for free time.
export async function bookingDbRows(table,{query={},bearer,adminDevice,maxRows=20000}={}) {
  const rows=[];
  for(let offset=0;;offset+=500){
    const page=await bookingDb(table,{bearer,adminDevice,query:{...query,limit:'500',offset:String(offset)}});
    rows.push(...page);
    if(rows.length>maxRows)throw new BookingDbError(413,'too_many','Túl sok adat. Válassz rövidebb időszakot.');
    if(page.length<500)return rows;
  }
}

export async function materializeMonthly(from,to,staffId=null) {
  await bookingDb('rpc/booking_materialize_monthly',{method:'POST',body:{p_from:from,p_to:to,p_staff:staffId}});
}

export function invalidateBookingMetadata() { catalogCache.clear(); hoursCache.clear(); }

export async function getBookingConfig({ fresh = false } = {}) {
  const load = async () => {
    const [services, barbers] = await Promise.all([
      bookingDb("booking_services", { query: {select: "id,staff_id,name,description,duration_minutes,price_huf",active:"eq.true",archived_at:"is.null",order:"sort_order.asc,name.asc"} }),
      bookingDb("booking_staff", { query: {select:"id,name,role,image_url,public_phone,booking_step_minutes",active:"eq.true",order:"sort_order.asc,name.asc"} }),
    ]);
    const publicBarbers=getTeamBarbers(barbers.map(b => ({ id:b.id,name:b.name,role:b.role,image:b.image_url || null,publicPhone:b.public_phone || null,bookingStepMinutes:b.booking_step_minutes })));
    const staffIds=new Set(publicBarbers.map(b=>b.id));
    return {
      services: services.filter(s=>staffIds.has(s.staff_id)).map(s => ({ id:s.id,staffId:s.staff_id,name:s.name,description:s.description,duration:s.duration_minutes,price:s.price_huf })),
      barbers:publicBarbers,
    };
  };
  return fresh ? load() : catalogCache.get("public-catalog", load);
}

async function getBookingHours({ fresh = false } = {}) {
  const load = () => bookingDb("booking_hours", { query: { select: "staff_id,weekday,opens,closes" } });
  return fresh ? load() : hoursCache.get("all-staff-hours", load);
}

export async function getMonthAvailability({ serviceId, barberId, month, now = Date.now(), freshMetadata = true,metadata }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || "")) throw new BookingDbError(400,"bad_month","Invalid month");
  const today = localDay(now);
  const latest = plusDays(today,MAX_ADVANCE_DAYS);
  if (month < today.slice(0,7) || month > latest.slice(0,7)) throw new BookingDbError(400,"out_of_range","Outside booking window");
  // A nyilvános kérések friss törzsadatot és munkaidőt használnak, több
  // szerverpéldány esetén is. A foglaltságot mentéskor újra ellenőrizzük.
  const [config, allHours] = metadata || await Promise.all([getBookingConfig({ fresh: freshMetadata }), getBookingHours({ fresh: freshMetadata })]);
  const service = config.services.find(s => s.id === serviceId);
  const eligible = config.barbers.filter(b => (barberId === "any" || b.id === barberId) && b.id === service?.staffId);
  if (!service || !eligible.length) throw new BookingDbError(400,"bad_selection","Service or barber unavailable");
  const [y,m] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y,m,0)).getUTCDate();
  const fromIso = new Date(Date.UTC(y,m-1,1)-86400000).toISOString();
  const untilIso = new Date(Date.UTC(y,m,lastDay+2)).toISOString();
  const eligibleIds = new Set(eligible.map(b=>b.id));

  const hours = allHours.filter(row => eligibleIds.has(row.staff_id));
  // Az összes barberre vonatkozó korábbi lekérdezés helyett csak a
  // kiválasztott munkatárs(ak) adott havi időpontjait kérjük le.
  const staffFilter = eligible.length === 1
    ? `eq.${eligible[0].id}`
    : `in.(${eligible.map(b => b.id).join(",")})`;
  const [off, appointments, recurring] = await Promise.all([
    bookingDbRows("booking_time_off", {query:{select:"id,staff_id,starts_at,ends_at,daily_start,daily_end",staff_id:staffFilter,starts_at:`lt.${untilIso}`,ends_at:`gt.${fromIso}`,order:'id.asc'}}),
    bookingDbRows("booking_appointments", {query:{select:"id,staff_id,starts_at,ends_at",staff_id:staffFilter,status:"neq.cancelled",starts_at:`lt.${untilIso}`,ends_at:`gt.${fromIso}`,order:'id.asc'}}),
    bookingDb('rpc/booking_monthly_blocks',{method:'POST',body:{p_from:`${month}-01`,p_to:plusDays(`${month}-${String(lastDay).padStart(2,'0')}`,1),p_staff:eligible[0].id}}),
  ]);
  const blockedByStaff = new Map(eligible.map(b => [b.id, []]));
  const {expandTimeOff}=await import('./timeOff.js');
  for (const interval of [...expandTimeOff(off,`${month}-01`,plusDays(`${month}-${String(lastDay).padStart(2,'0')}`,1)), ...appointments,...recurring]) blockedByStaff.get(interval.staff_id)?.push(interval);
  const workingByWeekday = new Map();
  for (const schedule of hours) {
    const bucket = workingByWeekday.get(schedule.weekday) || [];
    bucket.push(schedule);
    workingByWeekday.set(schedule.weekday, bucket);
  }
  const days = {};
  const candidates = {};
  for(let d=1;d<=lastDay;d++) {
    const day = `${month}-${String(d).padStart(2,"0")}`;
    if(day < today || day > latest) continue;
    const dow = weekday(day);
    const times = new Map();
    for (const schedule of workingByWeekday.get(dow) || []) {
      const begin = minutes(schedule.opens), finish = minutes(schedule.closes);
      const step = config.barbers.find(b => b.id === schedule.staff_id)?.bookingStepMinutes || 15;
      for (let start = begin; start + service.duration <= finish; start += step) {
        const time = fmtTime(start);
        const startMs = localToUtcMs(day,time);
        if(startMs === null || startMs < now + MIN_NOTICE_MS) continue;
        const endMs = startMs + service.duration*60000;
        if(intersects(startMs,endMs,blockedByStaff.get(schedule.staff_id) || [])) continue;
        const ids = times.get(time) || [];
        if(!ids.includes(schedule.staff_id)) ids.push(schedule.staff_id);
        times.set(time,ids);
      }
    }
    if(times.size) {
      days[day] = [...times.keys()].sort().map(value=>({value,available:true}));
      candidates[day] = Object.fromEntries([...times.entries()]);
    }
  }
  return { days, candidates, config, hasWorkingHours: hours.length > 0 };
}

export async function findEarliestAppointment({ serviceId, now = Date.now() }) {
  const metadata=await Promise.all([getBookingConfig({fresh:true}),getBookingHours({fresh:true})]);
  const today = localDay(now);
  const lastMonth = plusDays(today, MAX_ADVANCE_DAYS).slice(0, 7);
  let month = today.slice(0, 7);
  while (month <= lastMonth) {
    const available = await getMonthAvailability({ serviceId, barberId: 'any', month, now, freshMetadata: true,metadata });
    for (const date of Object.keys(available.days).sort()) {
      for (const slot of [...available.days[date]].filter(item => item.available).sort((a, b) => a.value.localeCompare(b.value))) {
        const candidates = available.candidates[date]?.[slot.value] || [];
        // A deterministic tie uses the same team order as the public carousel.
        const barber = available.config.barbers.find(member => candidates.includes(member.id));
        if (barber) return { barberId: barber.id, barberName: barber.name, serviceId, date, time: slot.value };
      }
    }
    const [year, number] = month.split('-').map(Number);
    month = new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 7);
  }
  return null;
}

export async function placeBooking({userId,guestEmail,guestName,guestPhone,serviceId,barberId,date,time,idempotencyKey}) {
  const hash=createHash('sha256').update(JSON.stringify({serviceId,barberId,date,time})).digest('hex');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idempotencyKey||''))throw new BookingDbError(400,'idempotency_required');
  const previous=await bookingDb('rpc/booking_idempotency_result',{method:'POST',body:{p_user:userId,p_key:idempotencyKey,p_hash:hash}});
  if(previous)return previous;
  const now=Date.now();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date||"") || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time||"")) {
    throw new BookingDbError(400,"bad_date","Invalid date/time");
  }
  const available = await getMonthAvailability({serviceId,barberId,month:date.slice(0,7),now,freshMetadata:true});
  const staffCandidates = available.candidates[date]?.[time] || [];
  if(!staffCandidates.length){
    const replay=await bookingDb('rpc/booking_idempotency_result',{method:'POST',body:{p_user:userId,p_key:idempotencyKey,p_hash:hash}});
    if(replay)return replay;
    throw new BookingDbError(409,'slot_taken','The selected slot is no longer available');
  }
  const service=available.config.services.find(s=>s.id===serviceId);
  const startMs=localToUtcMs(date,time);
  if(startMs === null) throw new BookingDbError(400,"bad_date","Invalid local time");
  for (const staffId of staffCandidates) {
    try {
      const row=await bookingDb('rpc/booking_create_idempotent',{
        method:'POST',body:{p_user:userId,p_key:idempotencyKey,p_hash:hash,p_booking:{guest_email:guestEmail,guest_name:guestName||null,guest_phone:guestPhone||null,staff_id:staffId,service_id:service.id,starts_at:new Date(startMs).toISOString(),ends_at:new Date(startMs+service.duration*60000).toISOString(),price_huf:service.price,service_name_snapshot:service.name,duration_minutes_snapshot:service.duration}},
      });
      if(!row?.id)throw new Error('Insert had no returned booking');
      return row;
    } catch(error) {
      if(error.message==='booking_quota')throw new BookingDbError(409,'booking_quota','Elérted az aktív foglalások megengedett számát. / You have reached the active booking limit.');
      if(error.message==='idempotency_conflict')throw new BookingDbError(409,'idempotency_conflict','Az ismételt kérés adatai eltérnek. / This retry has different booking details.');
      if(error instanceof BookingDbError && ['23P01','23505','P0001'].includes(error.code)) {
        const replay=await bookingDb('rpc/booking_idempotency_result',{method:'POST',body:{p_user:userId,p_key:idempotencyKey,p_hash:hash}});
        if(replay)return replay;
        // Another request won the race. For 'any', try a different barber.
        if(barberId === "any" && ["23P01","P0001"].includes(error.code)) continue;
        throw new BookingDbError(409,"slot_taken","Already reserved");
      }
      throw error;
    }
  }
  throw new BookingDbError(409,"slot_taken","Already reserved");
}
