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

// Salas (opcional, las activa el superadmin): si el profesional atiende en una
// sala, dos turnos no pueden ocupar la misma sala a la vez aunque sean de
// profesionales distintos. Devuelve la sala o null si no corresponde.
const salaDe = async (db, eid, prof) => {
  if (!prof.salaId) return null;
  const [e, s] = await Promise.all([
    db.doc(`empresas/${eid}`).get(),
    db.doc(`empresas/${eid}/salas/${prof.salaId}`).get(),
  ]);
  if (e.data()?.salas !== true || !s.exists || s.data().activa === false) {
    return null;
  }
  return {id: s.id, nombre: s.data().nombre || ""};
};

const turnosDeSala = (db, eid, salaId, fecha) =>
  db.collection(`empresas/${eid}/turnos`)
      .where("claveSala", "==", `${salaId}_${fecha}`);

const camposSala = (sala, fecha) => sala ?
  {salaId: sala.id, salaNombre: sala.nombre, claveSala: `${sala.id}_${fecha}`} :
  {};

// Turnos del dia que ocupan al profesional o a su sala.
const ocupados = async (db, eid, prof, fecha, sala) => {
  const propios = await turnosDelDia(db, eid, prof.id, fecha).get();
  if (!sala) return propios.docs;
  const deSala = await turnosDeSala(db, eid, sala.id, fecha).get();
  return [...propios.docs, ...deSala.docs];
};

const ocupadosTx = async (tx, db, eid, prof, fecha, sala) => {
  const propios = await tx.get(turnosDelDia(db, eid, prof.id, fecha));
  if (!sala) return propios.docs;
  const deSala = await tx.get(turnosDeSala(db, eid, sala.id, fecha));
  return [...propios.docs, ...deSala.docs];
};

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
  const sala = o.sala !== undefined ? o.sala : await salaDe(db, eid, prof);
  const docs = await ocupados(db, eid, prof, fecha, sala);
  const limite = Date.now() + (o.sinMargen ? 0 : MARGEN_MIN * 60000);
  const paso = servicio.duracionMin;
  const slots = [];
  (prof.horarios || []).filter((h) => h.dia === dia).forEach((h) => {
    const fin = aFecha(fecha, h.hasta, zona);
    let ini = aFecha(fecha, h.desde, zona);
    while (ini.plus({minutes: paso}) <= fin) {
      const a = ini.toMillis();
      const b = a + paso * 60000;
      if (a >= limite && !choca(docs, a, b, o.ignorar)) {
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
  const sala = await salaDe(db, eid, d.prof);
  const libres = await slotsDelDia(
      db, eid, d.prof, d.servicio, d.fecha, d.zona,
      {sinMargen: d.sinMargen, sala});
  if (!libres.includes(d.hora)) return false;

  const ini = aFecha(d.fecha, d.hora, d.zona).toMillis();
  const fin = ini + d.servicio.duracionMin * 60000;
  const ref = db.collection(`empresas/${eid}/turnos`).doc();

  return db.runTransaction(async (tx) => {
    const docs = await ocupadosTx(tx, db, eid, d.prof, d.fecha, sala);
    if (choca(docs, ini, fin)) return false;
    tx.set(ref, {
      profesionalId: d.prof.id,
      profesionalNombre: d.prof.nombre,
      servicioId: d.servicio.id,
      servicioNombre: d.servicio.nombre,
      precio: d.servicio.precio ?? 0,
      origen: d.origen || (esSimulado(d.cliente) ? "simulacion" : "bot"),
      clienteId: d.cliente,
      claveDia: `${d.prof.id}_${d.fecha}`,
      ...camposSala(sala, d.fecha),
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
  const sala = await salaDe(db, eid, d.prof);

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
      ...camposSala(sala, d.fecha),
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
  const sala = await salaDe(db, eid, d.prof);
  const libres = await slotsDelDia(
      db, eid, d.prof, d.servicio, d.fecha, d.zona,
      {ignorar: turnoId, sinMargen: true, sala});
  if (!libres.includes(d.hora)) return false;

  const ini = aFecha(d.fecha, d.hora, d.zona).toMillis();
  const fin = ini + d.servicio.duracionMin * 60000;
  const ref = db.doc(`empresas/${eid}/turnos/${turnoId}`);

  return db.runTransaction(async (tx) => {
    const docs = await ocupadosTx(tx, db, eid, d.prof, d.fecha, sala);
    if (choca(docs, ini, fin, turnoId)) return false;
    tx.update(ref, {
      profesionalId: d.prof.id,
      profesionalNombre: d.prof.nombre,
      claveDia: `${d.prof.id}_${d.fecha}`,
      ...(sala ? camposSala(sala, d.fecha) : {
        salaId: FieldValue.delete(), salaNombre: FieldValue.delete(),
        claveSala: FieldValue.delete(),
      }),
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
