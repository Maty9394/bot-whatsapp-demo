const {Timestamp, FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");

const MARGEN_MIN = 60;
const ACTIVOS = ["reservado", "confirmado"];

const aFecha = (fecha, hora, zona) =>
  DateTime.fromISO(`${fecha}T${hora}`, {zone: zona});

const turnosDelDia = (db, cid, profId, fecha) =>
  db.collection(`consultorios/${cid}/turnos`)
      .where("claveDia", "==", `${profId}_${fecha}`);

const choca = (docs, ini, fin) =>
  docs.map((d) => d.data())
      .filter((t) => ACTIVOS.includes(t.estado))
      .some((t) => ini < t.fin.toMillis() && fin > t.inicio.toMillis());

const slotsDelDia = async (db, cid, prof, practica, fecha, zona) => {
  const dia = DateTime.fromISO(fecha, {zone: zona}).weekday;
  const snap = await turnosDelDia(db, cid, prof.id, fecha).get();
  const limite = Date.now() + MARGEN_MIN * 60000;
  const paso = practica.duracionMin;
  const slots = [];
  prof.horarios.filter((h) => h.dia === dia).forEach((h) => {
    const fin = aFecha(fecha, h.hasta, zona);
    let ini = aFecha(fecha, h.desde, zona);
    while (ini.plus({minutes: paso}) <= fin) {
      const a = ini.toMillis();
      const b = a + paso * 60000;
      if (a >= limite && !choca(snap.docs, a, b)) {
        slots.push(ini.toFormat("HH:mm"));
      }
      ini = ini.plus({minutes: paso});
    }
  });
  return slots;
};

const diasConTurnos = async (db, cid, prof, practica, zona) => {
  const hoy = DateTime.now().setZone(zona).startOf("day");
  const fechas = Array.from({length: 14}, (_, i) =>
    hoy.plus({days: i}).toISODate());
  const slots = await Promise.all(fechas.map((f) =>
    slotsDelDia(db, cid, prof, practica, f, zona)));
  return fechas.filter((_, i) => slots[i].length > 0).slice(0, 10);
};

const reservar = async (db, cid, d) => {
  const libres = await slotsDelDia(
      db, cid, d.prof, d.practica, d.fecha, d.zona);
  if (!libres.includes(d.hora)) return false;

  const ini = aFecha(d.fecha, d.hora, d.zona).toMillis();
  const fin = ini + d.practica.duracionMin * 60000;
  const ref = db.collection(`consultorios/${cid}/turnos`).doc();

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(turnosDelDia(db, cid, d.prof.id, d.fecha));
    if (choca(snap.docs, ini, fin)) return false;
    tx.set(ref, {
      profesionalId: d.prof.id,
      profesionalNombre: d.prof.nombre,
      practicaId: d.practica.id,
      practicaNombre: d.practica.nombre,
      pacienteId: d.paciente,
      claveDia: `${d.prof.id}_${d.fecha}`,
      inicio: Timestamp.fromMillis(ini),
      fin: Timestamp.fromMillis(fin),
      estado: "reservado",
      recordatorioEnviado: false,
      creadoAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
};

module.exports = {slotsDelDia, diasConTurnos, reservar};
