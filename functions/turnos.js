const {Timestamp, FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const {esSimulado} = require("./simulacion");

const MARGEN_MIN = 60;
const ACTIVOS = ["reservado", "confirmado"];

const aFecha = (fecha, hora, zona) =>
  DateTime.fromISO(`${fecha}T${hora}`, {zone: zona});

const turnosDelDia = (db, eid, profId, fecha) =>
  db.collection(`empresas/${eid}/turnos`)
      .where("claveDia", "==", `${profId}_${fecha}`);

const choca = (docs, ini, fin, ignorar) =>
  docs.filter((d) => d.id !== ignorar).map((d) => d.data())
      .filter((t) => ACTIVOS.includes(t.estado))
      .some((t) => ini < t.fin.toMillis() && fin > t.inicio.toMillis());

// Bloqueos de agenda (vacaciones, feriados): rangos de dias completos para un
// profesional o, con profesionalId vacio, para toda la empresa.
const cargarBloqueos = async (db, eid) => {
  const snap = await db.collection(`empresas/${eid}/bloqueos`).get();
  return snap.docs.map((d) => ({id: d.id, ...d.data()}));
};

const bloqueado = (bloqueos, profId, fecha) => bloqueos.some((b) =>
  (!b.profesionalId || b.profesionalId === profId) &&
  fecha >= b.desde && fecha <= b.hasta);

// o.bloqueos: bloqueos ya cargados; o.ignorar: id de un turno que se esta
// moviendo; o.sinMargen: el personal puede agendar sin la hora de margen.
const slotsDelDia = async (db, eid, prof, servicio, fecha, zona, o = {}) => {
  const bloqueos = o.bloqueos || await cargarBloqueos(db, eid);
  if (bloqueado(bloqueos, prof.id, fecha)) return [];
  const dia = DateTime.fromISO(fecha, {zone: zona}).weekday;
  const snap = await turnosDelDia(db, eid, prof.id, fecha).get();
  const limite = Date.now() + (o.sinMargen ? 0 : MARGEN_MIN * 60000);
  const paso = servicio.duracionMin;
  const slots = [];
  (prof.horarios || []).filter((h) => h.dia === dia).forEach((h) => {
    const fin = aFecha(fecha, h.hasta, zona);
    let ini = aFecha(fecha, h.desde, zona);
    while (ini.plus({minutes: paso}) <= fin) {
      const a = ini.toMillis();
      const b = a + paso * 60000;
      if (a >= limite && !choca(snap.docs, a, b, o.ignorar)) {
        slots.push(ini.toFormat("HH:mm"));
      }
      ini = ini.plus({minutes: paso});
    }
  });
  return slots;
};

const diasConTurnos = async (db, eid, prof, servicio, zona) => {
  const hoy = DateTime.now().setZone(zona).startOf("day");
  const fechas = Array.from({length: 14}, (_, i) =>
    hoy.plus({days: i}).toISODate());
  const bloqueos = await cargarBloqueos(db, eid);
  const slots = await Promise.all(fechas.map((f) =>
    slotsDelDia(db, eid, prof, servicio, f, zona, {bloqueos})));
  return fechas.filter((_, i) => slots[i].length > 0).slice(0, 10);
};

const reservar = async (db, eid, d) => {
  const libres = await slotsDelDia(
      db, eid, d.prof, d.servicio, d.fecha, d.zona, {sinMargen: d.sinMargen});
  if (!libres.includes(d.hora)) return false;

  const ini = aFecha(d.fecha, d.hora, d.zona).toMillis();
  const fin = ini + d.servicio.duracionMin * 60000;
  const ref = db.collection(`empresas/${eid}/turnos`).doc();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(turnosDelDia(db, eid, d.prof.id, d.fecha));
    if (choca(snap.docs, ini, fin)) return false;
    tx.set(ref, {
      profesionalId: d.prof.id,
      profesionalNombre: d.prof.nombre,
      servicioId: d.servicio.id,
      servicioNombre: d.servicio.nombre,
      precio: d.servicio.precio ?? 0,
      origen: d.origen || (esSimulado(d.cliente) ? "simulacion" : "bot"),
      clienteId: d.cliente,
      claveDia: `${d.prof.id}_${d.fecha}`,
      inicio: Timestamp.fromMillis(ini),
      fin: Timestamp.fromMillis(fin),
      estado: "reservado",
      recordatorioEnviado: false,
      creadoAt: FieldValue.serverTimestamp(),
      ...(d.extra || {}),
    });
    return ref.id;
  });
};

// Sobreturno: el personal encima un turno sobre otro a proposito (por ejemplo
// una urgencia). No exige que el horario este libre, pero respeta los bloqueos
// de agenda, no admite horarios que ya pasaron y tiene un tope por dia para
// que no se use como forma de saltarse la agenda. Devuelve {id} o {error}
// con "bloqueado", "pasado" o "limite".
const MAX_SOBRETURNOS_DIA = 3;
const reservarSobreturno = async (db, eid, d) => {
  const bloqueos = await cargarBloqueos(db, eid);
  if (bloqueado(bloqueos, d.prof.id, d.fecha)) return {error: "bloqueado"};
  const ini = aFecha(d.fecha, d.hora, d.zona).toMillis();
  const fin = ini + d.servicio.duracionMin * 60000;
  if (fin <= Date.now()) return {error: "pasado"};
  const ref = db.collection(`empresas/${eid}/turnos`).doc();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(turnosDelDia(db, eid, d.prof.id, d.fecha));
    const hay = snap.docs.map((x) => x.data())
        .filter((t) => ACTIVOS.includes(t.estado) && t.sobreturno === true);
    if (hay.length >= MAX_SOBRETURNOS_DIA) return {error: "limite"};
    tx.set(ref, {
      profesionalId: d.prof.id,
      profesionalNombre: d.prof.nombre,
      servicioId: d.servicio.id,
      servicioNombre: d.servicio.nombre,
      precio: d.servicio.precio ?? 0,
      origen: d.origen || "panel",
      sobreturno: true,
      clienteId: d.cliente,
      claveDia: `${d.prof.id}_${d.fecha}`,
      inicio: Timestamp.fromMillis(ini),
      fin: Timestamp.fromMillis(fin),
      estado: "reservado",
      recordatorioEnviado: false,
      creadoAt: FieldValue.serverTimestamp(),
    });
    return {id: ref.id};
  });
};

// Mueve un turno existente a otro dia, hora o profesional. Devuelve false si
// el horario ya no esta libre.
const reprogramar = async (db, eid, turnoId, d) => {
  const libres = await slotsDelDia(
      db, eid, d.prof, d.servicio, d.fecha, d.zona,
      {ignorar: turnoId, sinMargen: true});
  if (!libres.includes(d.hora)) return false;

  const ini = aFecha(d.fecha, d.hora, d.zona).toMillis();
  const fin = ini + d.servicio.duracionMin * 60000;
  const ref = db.doc(`empresas/${eid}/turnos/${turnoId}`);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(turnosDelDia(db, eid, d.prof.id, d.fecha));
    if (choca(snap.docs, ini, fin, turnoId)) return false;
    tx.update(ref, {
      profesionalId: d.prof.id,
      profesionalNombre: d.prof.nombre,
      claveDia: `${d.prof.id}_${d.fecha}`,
      inicio: Timestamp.fromMillis(ini),
      fin: Timestamp.fromMillis(fin),
      estado: "reservado",
      recordatorioEnviado: false,
      reprogramadoAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
};

module.exports = {
  slotsDelDia, diasConTurnos, reservar, reservarSobreturno, reprogramar,
  cargarBloqueos, bloqueado, MAX_SOBRETURNOS_DIA,
};
