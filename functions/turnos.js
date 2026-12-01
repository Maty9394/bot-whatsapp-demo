const {Timestamp, FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");

const MARGEN_MIN = 60;
const ACTIVOS = ["reservado", "confirmado"];

const aFecha = (fecha, hora, zona) =>
  DateTime.fromISO(`${fecha}T${hora}`, {zone: zona});

const turnosDelDia = (db, eid, profId, fecha) =>
  db.collection(`empresas/${eid}/turnos`)
      .where("claveDia", "==", `${profId}_${fecha}`);

const choca = (docs, ini, fin) =>
  docs.map((d) => d.data())
      .filter((t) => ACTIVOS.includes(t.estado))
      .some((t) => ini < t.fin.toMillis() && fin > t.inicio.toMillis());

const slotsDelDia = async (db, eid, prof, servicio, fecha, zona) => {
  const dia = DateTime.fromISO(fecha, {zone: zona}).weekday;
  const snap = await turnosDelDia(db, eid, prof.id, fecha).get();
  const limite = Date.now() + MARGEN_MIN * 60000;
  const paso = servicio.duracionMin;
  const slots = [];
  (prof.horarios || []).filter((h) => h.dia === dia).forEach((h) => {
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

const diasConTurnos = async (db, eid, prof, servicio, zona) => {
  const hoy = DateTime.now().setZone(zona).startOf("day");
  const fechas = Array.from({length: 14}, (_, i) =>
    hoy.plus({days: i}).toISODate());
  const slots = await Promise.all(fechas.map((f) =>
    slotsDelDia(db, eid, prof, servicio, f, zona)));
  return fechas.filter((_, i) => slots[i].length > 0).slice(0, 10);
};

const reservar = async (db, eid, d) => {
  const libres = await slotsDelDia(
      db, eid, d.prof, d.servicio, d.fecha, d.zona);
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
      clienteId: d.cliente,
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
