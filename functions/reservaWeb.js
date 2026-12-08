const {FieldValue, Timestamp} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const {fallo, normalizarTelefono} = require("./acceso");
const turnos = require("./turnos");
const espera = require("./espera");
const {avisarCambio, cuando} = require("./avisos");
const {etiquetasDe} = require("./rubros");

// Reserva de turnos por web: pagina publica /reservar/?c=<id de la empresa>.
// Esta apagada hasta que se activa por empresa (empresa.reservaWeb === true).
// Como no hay sesion, se limita el abuso: honeypot, tope de turnos futuros
// por telefono y tope de reservas por hora en cada empresa.
const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const HORA = /^\d{2}:\d{2}$/;
const DIAS_ADELANTE = 60;
const MAX_FUTUROS_POR_TEL = 3;
const MAX_POR_HORA = 30;

const cargarEmpresa = async (db, id) => {
  const eid = String(id || "");
  if (!/^[a-z0-9-]{1,60}$/.test(eid)) throw fallo("not-found", "No existe.");
  const snap = await db.doc(`empresas/${eid}`).get();
  const emp = snap.data();
  if (!emp || emp.activa === false || emp.reservaWeb !== true) {
    throw fallo("not-found", "La reserva por web no está disponible.");
  }
  return {eid, emp};
};

const cargarSV = async (db, eid, d) => {
  const [p, s] = await Promise.all([
    db.doc(`empresas/${eid}/profesionales/${String(d.profesionalId || "-")}`).get(),
    db.doc(`empresas/${eid}/servicios/${String(d.servicioId || "-")}`).get(),
  ]);
  const prof = p.exists ? {id: p.id, ...p.data()} : null;
  const servicio = s.exists ? {id: s.id, ...s.data()} : null;
  if (!prof || prof.activo === false || !servicio || servicio.activo === false ||
      (prof.serviciosIds && !prof.serviciosIds.includes(servicio.id))) {
    throw fallo("not-found", "Elegí otra opción.");
  }
  return {prof, servicio};
};

const validarFecha = (emp, fecha) => {
  if (!FECHA.test(String(fecha || ""))) {
    throw fallo("invalid-argument", "La fecha no es válida.");
  }
  const hoy = DateTime.now().setZone(emp.zonaHoraria).startOf("day");
  const f = DateTime.fromISO(fecha, {zone: emp.zonaHoraria});
  if (!f.isValid || f < hoy || f > hoy.plus({days: DIAS_ADELANTE})) {
    throw fallo("invalid-argument", "Elegí una fecha de los próximos días.");
  }
};

// Datos para armar el formulario.
const info = async (db, d) => {
  const {eid, emp} = await cargarEmpresa(db, d.c);
  const [ss, ps] = await Promise.all([
    db.collection(`empresas/${eid}/servicios`).get(),
    db.collection(`empresas/${eid}/profesionales`).get(),
  ]);
  const servicios = ss.docs.filter((x) => x.data().activo !== false)
      .map((x) => ({
        id: x.id, nombre: x.data().nombre, duracionMin: x.data().duracionMin,
        precio: x.data().precio ?? null,
      }));
  const ids = new Set(servicios.map((s) => s.id));
  const profesionales = ps.docs.filter((x) => x.data().activo !== false)
      .map((x) => ({
        id: x.id, nombre: x.data().nombre,
        especialidad: x.data().especialidad || "",
        serviciosIds: (x.data().serviciosIds || []).filter((i) => ids.has(i)),
      })).filter((p) => p.serviciosIds.length > 0);
  const et = etiquetasDe(emp);
  return {
    nombre: emp.nombre, direccion: emp.direccion || "",
    etiquetas: {
      turno: et.turno, servicio: et.servicio, profesional: et.profesional,
    },
    servicios, profesionales, dias: DIAS_ADELANTE,
  };
};

const horarios = async (db, d) => {
  const {eid, emp} = await cargarEmpresa(db, d.c);
  const {prof, servicio} = await cargarSV(db, eid, d);
  validarFecha(emp, d.fecha);
  const horas = await turnos.slotsDelDia(
      db, eid, prof, servicio, d.fecha, emp.zonaHoraria);
  return {horas};
};

const reservar = async (db, d) => {
  const {eid, emp} = await cargarEmpresa(db, d.c);
  // Los robots suelen completar todos los campos, incluido este oculto.
  if (d.web) throw fallo("invalid-argument", "No se pudo reservar.");
  const {prof, servicio} = await cargarSV(db, eid, d);
  validarFecha(emp, d.fecha);
  if (!HORA.test(String(d.hora || ""))) {
    throw fallo("invalid-argument", "El horario no es válido.");
  }
  const tel = normalizarTelefono(d.telefono);
  if (!tel) {
    throw fallo("invalid-argument",
        "El teléfono no es válido. Escribilo con código de área, sin 0 ni 15.");
  }
  const nombre = String(d.nombre || "").trim().replace(/\s+/g, " ").slice(0, 60);
  if (nombre.length < 3) {
    throw fallo("invalid-argument", "Escribí tu nombre y apellido.");
  }

  // Topes anti abuso.
  const hace1h = Timestamp.fromMillis(Date.now() - 3600000);
  const recientes = await db.collection(`empresas/${eid}/turnos`)
      .where("creadoAt", ">=", hace1h).get();
  if (recientes.docs.filter((x) => x.data().origen === "web").length >=
      MAX_POR_HORA) {
    throw fallo("resource-exhausted",
        "Hay muchas reservas en este momento. Probá en un rato.");
  }
  const mios = await db.collection(`empresas/${eid}/turnos`)
      .where("clienteId", "==", tel).get();
  const futuros = mios.docs.filter((x) =>
    ["reservado", "confirmado"].includes(x.data().estado) &&
    x.data().inicio.toMillis() > Date.now()).length;
  if (futuros >= MAX_FUTUROS_POR_TEL) {
    throw fallo("failed-precondition",
        "Ya tenés varios turnos reservados. Para más, escribinos por WhatsApp.");
  }

  const libres = await turnos.slotsDelDia(
      db, eid, prof, servicio, d.fecha, emp.zonaHoraria);
  if (!libres.includes(d.hora)) {
    throw fallo("failed-precondition",
        "Ese horario ya no está libre. Elegí otro.");
  }
  const id = await turnos.reservar(db, eid, {
    prof, servicio, fecha: d.fecha, hora: d.hora, zona: emp.zonaHoraria,
    cliente: tel, origen: "web",
  });
  if (!id) {
    throw fallo("failed-precondition",
        "Ese horario ya no está libre. Elegí otro.");
  }

  // Si el paciente ya existe se conserva su nombre; si no, se crea la ficha.
  const cRef = db.doc(`empresas/${eid}/clientes/${tel}`);
  const c = (await cRef.get()).data();
  if (!c?.nombre) {
    await cRef.set({nombre, telefono: tel, creadoPor: "web",
      creadoAt: FieldValue.serverTimestamp()}, {merge: true});
  }
  await espera.cerrar(db, eid, tel, servicio.id);

  const ms = DateTime.fromISO(`${d.fecha}T${d.hora}`,
      {zone: emp.zonaHoraria}).toMillis();
  const et = etiquetasDe(emp);
  // Confirmacion por WhatsApp; si no se puede enviar, igual queda reservado.
  let avisado = false;
  try {
    avisado = !!(await avisarCambio(db, eid, emp, tel,
        `Reservaste un ${et.turno.s} desde la web: ${servicio.nombre} con ` +
        `${prof.nombre}, ${cuando(emp, ms)}. Para cancelarlo o cambiarlo ` +
        "escribinos por acá."));
  } catch (e) {
    avisado = false;
  }
  return {
    ok: true, avisado,
    resumen: {
      servicio: servicio.nombre, profesional: prof.nombre,
      cuando: cuando(emp, ms), lugar: emp.direccion || "",
    },
  };
};

module.exports = {info, horarios, reservar};
