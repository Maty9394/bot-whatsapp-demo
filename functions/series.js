const {FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const turnos = require("./turnos");
const espera = require("./espera");
const {
  acceso, fallo, normalizarTelefono, phoneIdDe, propio,
} = require("./acceso");
const {avisarCambio} = require("./avisos");
const {etiquetasDe} = require("./rubros");

// Turnos fijos: una serie repite el mismo dia y hora todas las semanas
// (por ejemplo, un paciente de psicologia que viene los martes a las 18).
// El sistema crea los turnos de las proximas SEMANAS semanas y una tarea
// diaria los renueva. Un turno de la serie se puede cancelar o mover sin
// afectar al resto.
const SEMANAS = 4;
const ACTIVOS = ["reservado", "confirmado"];
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const HORA = /^\d{2}:\d{2}$/;
const DIAS = ["", "lunes", "martes", "miércoles", "jueves", "viernes",
  "sábados", "domingos"];

const cargar = async (db, eid, coleccion, id) => {
  const d = await db.doc(`empresas/${eid}/${coleccion}/${id}`).get();
  return d.exists ? {id: d.id, ...d.data()} : null;
};

// Crea los turnos de la serie que faltan hasta SEMANAS semanas adelante.
// Las fechas que no se pudieron reservar (bloqueo, horario ocupado) se
// guardan en `saltadas` y no se reintentan.
const generar = async (db, eid, emp, ref, serie, semanas = SEMANAS) => {
  const zona = emp.zonaHoraria;
  const hoy = DateTime.now().setZone(zona).startOf("day");
  const tope = hoy.plus({weeks: semanas});
  let ini = DateTime.max(hoy, DateTime.fromISO(serie.desde, {zone: zona}));
  if (serie.generadoHasta) {
    ini = DateTime.max(ini,
        DateTime.fromISO(serie.generadoHasta, {zone: zona}).plus({days: 1}));
  }
  const hasta = serie.hasta ?
    DateTime.fromISO(serie.hasta, {zone: zona}) : null;
  const [prof, servicio] = await Promise.all([
    cargar(db, eid, "profesionales", serie.profesionalId),
    cargar(db, eid, "servicios", serie.servicioId),
  ]);
  if (!prof || !servicio) return {creadas: [], saltadas: []};

  const creadas = [];
  const saltadas = [];
  for (let f = ini; f <= tope; f = f.plus({days: 1})) {
    if (f.weekday !== serie.dia || (hasta && f > hasta)) continue;
    const fecha = f.toISODate();
    const id = await turnos.reservar(db, eid, {
      prof, servicio, fecha, hora: serie.hora, zona, cliente: serie.clienteId,
      sinMargen: true, origen: "serie", extra: {serieId: ref.id},
    });
    (id ? creadas : saltadas).push(fecha);
  }
  const cambios = {generadoHasta: tope.toISODate()};
  if (saltadas.length) cambios.saltadas = FieldValue.arrayUnion(...saltadas);
  await ref.update(cambios);
  return {creadas, saltadas};
};

// Tarea diaria: renueva todas las series activas.
const renovarSeries = async (db) => {
  let total = 0;
  const empresas = await db.collection("empresas").get();
  for (const e of empresas.docs) {
    if (e.data().activa === false) continue;
    const snap = await e.ref.collection("series")
        .where("activa", "==", true).get();
    for (const s of snap.docs) {
      const r = await generar(db, e.id, e.data(), s.ref, s.data());
      total += r.creadas.length;
    }
  }
  return total;
};

const descripcion = (emp, s, profNombre) =>
  `${DIAS[s.dia]} a las ${s.hora} con ${profNombre}`;

// El personal crea una serie desde el panel. `fecha` es el primer turno.
const crearSerie = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  propio(yo, String(d.profesionalId || "-"));
  if (!FECHA.test(String(d.fecha || "")) || !HORA.test(String(d.hora || ""))) {
    throw fallo("invalid-argument", "Fecha u hora no válidas.");
  }
  const tel = normalizarTelefono(d.telefono);
  if (!tel) throw fallo("invalid-argument", "El teléfono no es válido.");
  const [prof, servicio] = await Promise.all([
    cargar(db, eid, "profesionales", String(d.profesionalId || "-")),
    cargar(db, eid, "servicios", String(d.servicioId || "-")),
  ]);
  if (!prof || !servicio) {
    throw fallo("not-found", "Falta elegir servicio y profesional.");
  }
  const hasta = d.hasta ? String(d.hasta) : null;
  if (hasta && (!FECHA.test(hasta) || hasta < d.fecha)) {
    throw fallo("invalid-argument", "La fecha de fin no es válida.");
  }

  const cRef = db.doc(`empresas/${eid}/clientes/${tel}`);
  const c = (await cRef.get()).data();
  const nombre = String(d.nombre || "").trim().slice(0, 60);
  if (!c?.nombre && nombre.length < 3) {
    throw fallo("invalid-argument",
        "Escribí el nombre del cliente (mínimo 3 letras).");
  }

  // La primera fecha tiene que estar libre; si no, no tiene sentido crearla.
  const libres = await turnos.slotsDelDia(db, eid, prof, servicio, d.fecha,
      emp.zonaHoraria, {sinMargen: true});
  if (!libres.includes(d.hora)) {
    throw fallo("failed-precondition",
        "Ese horario ya no está libre. Elegí otro.");
  }

  const dia = DateTime.fromISO(d.fecha, {zone: emp.zonaHoraria}).weekday;
  const ref = db.collection(`empresas/${eid}/series`).doc();
  const serie = {
    profesionalId: prof.id, profesionalNombre: prof.nombre,
    servicioId: servicio.id, servicioNombre: servicio.nombre,
    clienteId: tel, dia, hora: d.hora, desde: d.fecha, hasta,
    activa: true, saltadas: [], creadoAt: FieldValue.serverTimestamp(),
  };
  await ref.set(serie);
  if (!c?.nombre) {
    await cRef.set({nombre, telefono: tel, creadoPor: "panel"}, {merge: true});
  }
  const r = await generar(db, eid, emp, ref, serie);

  const aviso = d.avisar === false ? "no" : await avisarCambio(db, eid, emp,
      tel, `Agendamos tus ${etiquetasDe(emp).turno.p} fijas: todos los ` +
      `${descripcion(emp, serie, prof.nombre)}. Si algún día no podés venir, ` +
      "avisanos.");
  return {serieId: ref.id, creadas: r.creadas.length, saltadas: r.saltadas,
    aviso};
};

// Termina la serie: no se crean mas turnos y se cancelan los que quedan.
const cancelarSerie = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  const ref = db.doc(`empresas/${eid}/series/${String(d.serieId || "-")}`);
  const snap = await ref.get();
  if (!snap.exists) throw fallo("not-found", "No encontramos esa serie.");
  const serie = snap.data();
  propio(yo, serie.profesionalId);
  await ref.update({
    activa: false, terminadaAt: FieldValue.serverTimestamp(),
  });

  const ahora = Date.now();
  const futuros = await db.collection(`empresas/${eid}/turnos`)
      .where("serieId", "==", ref.id).get();
  const aCancelar = futuros.docs.filter((t) =>
    ACTIVOS.includes(t.data().estado) && t.data().inicio.toMillis() > ahora);
  const phoneId = await phoneIdDe(db, eid);
  for (const t of aCancelar) {
    await t.ref.update({
      estado: "cancelado", canceladoAt: FieldValue.serverTimestamp(),
      canceladoPor: "serie",
    });
    await espera.notificar(db, eid, emp, {id: t.id, ...t.data()}, phoneId);
  }
  const aviso = d.avisar === false ? "no" : await avisarCambio(db, eid, emp,
      serie.clienteId, `Terminamos tus ${etiquetasDe(emp).turno.p} fijas de ` +
      `los ${descripcion(emp, serie, serie.profesionalNombre)}. Escribinos ` +
      "si querés agendar de nuevo.");
  return {canceladas: aCancelar.length, aviso};
};

module.exports = {generar, renovarSeries, crearSerie, cancelarSerie, SEMANAS};
