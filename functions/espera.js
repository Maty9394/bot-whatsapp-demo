const {FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const turnos = require("./turnos");
const {avisarLiberado, cuando} = require("./avisos");
const {phoneIdDe} = require("./acceso");
const {esSimulado} = require("./simulacion");

const VIGENCIA_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_AVISOS = 3;

const col = (db, eid) => db.collection(`empresas/${eid}/espera`);

const anotar = async (db, eid, {cliente, servicioId, profId}) => {
  await col(db, eid).doc(`${cliente}_${servicioId}_${profId}`).set({
    clienteId: cliente, servicioId, profesionalId: profId,
    estado: "activa", creadoAt: FieldValue.serverTimestamp(),
  });
};

// Cuando el cliente consigue turno, deja de esperar ese servicio.
const cerrar = async (db, eid, cliente, servicioId) => {
  const snap = await col(db, eid).where("clienteId", "==", cliente).get();
  await Promise.all(snap.docs
      .filter((d) => d.data().servicioId === servicioId &&
        d.data().estado === "activa")
      .map((d) => d.ref.update({estado: "cumplida"})));
};

// Se libero un horario: lo ofrece a los primeros de la lista de espera que lo
// puedan tomar. Gana el primero que responda que si.
const notificar = async (db, eid, emp, turno, phoneIdDado) => {
  const inicio = turno.inicio.toMillis();
  if (inicio < Date.now()) return 0;
  // Un turno del chat de prueba no es un horario real que se libera.
  if (esSimulado(turno.clienteId)) return 0;
  const phoneId = phoneIdDado || await phoneIdDe(db, eid);
  if (!phoneId) return 0;

  const snap = await col(db, eid)
      .where("servicioId", "==", turno.servicioId).get();
  const candidatos = snap.docs
      .map((d) => ({ref: d.ref, ...d.data()}))
      .filter((w) => w.estado === "activa" &&
        w.profesionalId === turno.profesionalId &&
        w.clienteId !== turno.clienteId &&
        Date.now() - (w.creadoAt?.toMillis?.() || 0) < VIGENCIA_MS)
      .sort((a, b) => (a.creadoAt?.toMillis?.() || 0) -
        (b.creadoAt?.toMillis?.() || 0))
      .slice(0, MAX_AVISOS);
  if (!candidatos.length) return 0;

  const dt = DateTime.fromMillis(inicio, {zone: emp.zonaHoraria});
  const fecha = dt.toISODate();
  const hora = dt.toFormat("HH:mm");
  const [prof, servicio] = await Promise.all([
    db.doc(`empresas/${eid}/profesionales/${turno.profesionalId}`).get(),
    db.doc(`empresas/${eid}/servicios/${turno.servicioId}`).get(),
  ]);
  if (!prof.exists || !servicio.exists) return 0;
  const p = {id: prof.id, ...prof.data()};
  const s = {id: servicio.id, ...servicio.data()};
  const libres = await turnos.slotsDelDia(
      db, eid, p, s, fecha, emp.zonaHoraria);
  if (!libres.includes(hora)) return 0;

  const detalle = `${s.nombre} con ${p.nombre}, ` +
    `${cuando(emp, inicio)}`;
  const payload = `we|${s.id}|${p.id}|${fecha}|${hora}`;
  let n = 0;
  for (const w of candidatos) {
    const ok = await avisarLiberado(
        db, eid, emp, phoneId, w.clienteId, detalle, payload);
    if (ok) {
      n++;
      await w.ref.update({avisadoAt: FieldValue.serverTimestamp()});
    }
  }
  return n;
};

module.exports = {anotar, cerrar, notificar};
