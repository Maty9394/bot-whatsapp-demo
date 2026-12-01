const {FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const wa = require("./wa");
const turnos = require("./turnos");

const MENU = [
  {id: "turno", title: "Sacar turno"},
  {id: "mis_turnos", title: "Mis turnos"},
  {id: "precios", title: "Precios y obras sociales"},
  {id: "secretaria", title: "Hablar con secretaría"},
];

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const titulo = (f) =>
  cap(DateTime.fromISO(f).setLocale("es").toFormat("cccc dd/MM"));
const plata = (n) => `$${n.toLocaleString("es-AR")}`;
const cuando = (c, ts) =>
  DateTime.fromMillis(ts.toMillis(), {zone: c.cons.zonaHoraria})
      .setLocale("es").toFormat("ccc dd/MM HH:mm");

const say = (c, msg) => wa.texto(c.phoneId, c.from, msg);
const menu = (c, intro) =>
  wa.lista(c.phoneId, c.from, intro, "Ver opciones", MENU);
const col = (c, nombre) =>
  c.db.collection(`consultorios/${c.cid}/${nombre}`);
const cargar = async (c, nombre, id) => {
  const d = await col(c, nombre).doc(id).get();
  return d.exists ? {id: d.id, ...d.data()} : null;
};
const sinOpciones = async (c, msg) => {
  await say(c, msg);
  return menu(c, "¿Querés elegir otra opción?");
};

const precios = async (c) => {
  const [pr, os] = await Promise.all([
    col(c, "practicas").get(),
    col(c, "obrasSociales").where("aceptada", "==", true).get(),
  ]);
  const lineas = pr.docs.map((d) => {
    const p = d.data();
    return `• ${p.nombre} (${p.duracionMin} min): ${plata(p.precio)}`;
  });
  const obras = os.docs.map((d) => d.data().nombre).join(", ");
  await say(c, "*Consulta particular*\n" + lineas.join("\n") +
    "\n\n*Obras sociales*\n" + obras);
  return menu(c, "¿Te ayudo con algo más?");
};

const elegirPractica = async (c) => {
  const snap = await col(c, "practicas").get();
  const filas = snap.docs.slice(0, 10).map((d) => ({
    id: `pr|${d.id}`,
    title: d.data().nombre.slice(0, 24),
    description: `${d.data().duracionMin} min`,
  }));
  await wa.lista(c.phoneId, c.from,
      "¿Qué turno necesitás?", "Elegir", filas);
};

const elegirDia = async (c, practicaId, profId) => {
  const [prof, practica] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "practicas", practicaId),
  ]);
  const dias = await turnos.diasConTurnos(
      c.db, c.cid, prof, practica, c.cons.zonaHoraria);
  if (!dias.length) {
    return sinOpciones(c, "No hay turnos disponibles en los próximos días.");
  }
  const filas = dias.map((f) => ({
    id: `dia|${practicaId}|${profId}|${f}`,
    title: titulo(f),
  }));
  await wa.lista(c.phoneId, c.from,
      `Turno con ${prof.nombre}. ¿Qué día te queda bien?`,
      "Elegir día", filas);
};

const elegirProfesional = async (c, practicaId) => {
  const snap = await col(c, "profesionales")
      .where("practicasIds", "array-contains", practicaId).get();
  const profs = snap.docs
      .map((d) => ({id: d.id, ...d.data()}))
      .filter((p) => p.activo);
  if (!profs.length) {
    return sinOpciones(c, "Por ahora no hay profesionales para ese turno.");
  }
  if (profs.length === 1) return elegirDia(c, practicaId, profs[0].id);
  const filas = profs.slice(0, 10).map((p) => ({
    id: `pf|${practicaId}|${p.id}`,
    title: p.nombre.slice(0, 24),
    description: p.especialidad,
  }));
  await wa.lista(c.phoneId, c.from,
      "¿Con quién querés atenderte?", "Elegir", filas);
};

const elegirHora = async (c, practicaId, profId, fecha) => {
  const [prof, practica] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "practicas", practicaId),
  ]);
  const slots = await turnos.slotsDelDia(
      c.db, c.cid, prof, practica, fecha, c.cons.zonaHoraria);
  if (!slots.length) {
    await say(c, "Ese día ya no tiene horarios. Elegí otro.");
    return elegirDia(c, practicaId, profId);
  }
  const filas = slots.slice(0, 10).map((h) => ({
    id: `hr|${practicaId}|${profId}|${fecha}|${h}`,
    title: h,
  }));
  await wa.lista(c.phoneId, c.from,
      `Horarios del ${titulo(fecha)}:`, "Elegir horario", filas);
};

const confirmar = async (c, practicaId, profId, fecha, hora) => {
  const [prof, practica] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "practicas", practicaId),
  ]);
  await wa.botones(c.phoneId, c.from,
      "¿Confirmás este turno?\n\n" +
      `*${practica.nombre}* con ${prof.nombre}\n` +
      `${titulo(fecha)} a las ${hora}\n` +
      `Valor: ${plata(practica.precio)}`,
      [[`ok|${practicaId}|${profId}|${fecha}|${hora}`, "Confirmar"],
        ["no", "Cancelar"]]);
};

const pedirNombreOConfirmar = async (c, practicaId, profId, fecha, hora) => {
  const pac = await col(c, "pacientes").doc(c.from).get();
  if (pac.exists && pac.data().nombre) {
    return confirmar(c, practicaId, profId, fecha, hora);
  }
  await say(c, "¿A nombre de quién agendamos el turno? " +
    "Escribí nombre y apellido.");
  return {pendiente: {tipo: "nombre", practicaId, profId, fecha, hora}};
};

const agendar = async (c, practicaId, profId, fecha, hora) => {
  const [prof, practica] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "practicas", practicaId),
  ]);
  const ok = await turnos.reservar(c.db, c.cid, {
    prof, practica, fecha, hora,
    zona: c.cons.zonaHoraria, paciente: c.from,
  });
  if (!ok) {
    await say(c, "Ese horario ya no está disponible. Elegí otro.");
    return elegirHora(c, practicaId, profId, fecha);
  }
  await say(c, "✅ *Turno confirmado*\n\n" +
    `*${practica.nombre}* con ${prof.nombre}\n` +
    `${titulo(fecha)} a las ${hora}\n${c.cons.direccion}\n\n` +
    "Si necesitás cancelarlo, entrá a *Mis turnos*.");
  return menu(c, "¿Te ayudo con algo más?");
};

const misTurnos = async (c) => {
  const snap = await col(c, "turnos").where("pacienteId", "==", c.from).get();
  const ahora = Date.now();
  const prox = snap.docs
      .map((d) => ({id: d.id, ...d.data()}))
      .filter((t) => ["reservado", "confirmado"].includes(t.estado) &&
        t.inicio.toMillis() > ahora)
      .sort((a, b) => a.inicio.toMillis() - b.inicio.toMillis())
      .slice(0, 10);
  if (!prox.length) return sinOpciones(c, "No tenés turnos próximos.");
  const filas = prox.map((t) => ({
    id: `cx|${t.id}`,
    title: cuando(c, t.inicio),
    description: `${t.practicaNombre} - ${t.profesionalNombre}`.slice(0, 72),
  }));
  await wa.lista(c.phoneId, c.from,
      "Tus próximos turnos. Elegí uno si querés cancelarlo:",
      "Ver turnos", filas);
};

const pedirCancelar = async (c, id) => {
  const t = await cargar(c, "turnos", id);
  if (!t || t.pacienteId !== c.from) {
    return sinOpciones(c, "No encontré ese turno.");
  }
  await wa.botones(c.phoneId, c.from,
      `¿Cancelás ${t.practicaNombre} del ${cuando(c, t.inicio)}?`,
      [[`cxok|${id}`, "Sí, cancelar"], ["cxno", "No, mantener"]]);
};

const cancelar = async (c, id) => {
  const t = await cargar(c, "turnos", id);
  if (!t || t.pacienteId !== c.from) {
    return sinOpciones(c, "No encontré ese turno.");
  }
  await col(c, "turnos").doc(id).update({
    estado: "cancelado",
    canceladoAt: FieldValue.serverTimestamp(),
  });
  await say(c, "Listo, cancelamos tu turno.");
  return menu(c, "¿Te ayudo con algo más?");
};

const confirmarAsistencia = async (c, id) => {
  const t = await cargar(c, "turnos", id);
  if (!t || t.pacienteId !== c.from) {
    return sinOpciones(c, "No encontré ese turno.");
  }
  if (t.estado === "cancelado") {
    return sinOpciones(c, "Ese turno ya estaba cancelado.");
  }
  await col(c, "turnos").doc(id).update({
    estado: "confirmado",
    confirmadoAt: FieldValue.serverTimestamp(),
  });
  return say(c, "¡Gracias por confirmar! Te esperamos el " +
    `${cuando(c, t.inicio)} en ${c.cons.direccion}.`);
};

const procesar = async (c, msg, conv) => {
  if (!conv) {
    await say(c, c.cons.bienvenida);
    return menu(c, "¿En qué te puedo ayudar?");
  }

  const pide = ["menu", "menú"].includes(c.raw.toLowerCase());
  if (conv.pendiente?.tipo === "nombre" && !c.opcion && !pide) {
    const nombre = c.raw.slice(0, 60);
    if (nombre.length < 3) {
      await say(c, "Escribí tu nombre y apellido, por favor.");
      return {pendiente: conv.pendiente};
    }
    const p = conv.pendiente;
    await col(c, "pacientes").doc(c.from).set({
      nombre,
      telefono: c.from,
      consentimientoAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    return confirmar(c, p.practicaId, p.profId, p.fecha, p.hora);
  }

  const [accion, ...a] = c.opcion.split("|");
  switch (accion) {
    case "turno": return elegirPractica(c);
    case "pr": return elegirProfesional(c, a[0]);
    case "pf": return elegirDia(c, a[0], a[1]);
    case "dia": return elegirHora(c, a[0], a[1], a[2]);
    case "hr": return pedirNombreOConfirmar(c, a[0], a[1], a[2], a[3]);
    case "ok": return agendar(c, a[0], a[1], a[2], a[3]);
    case "no":
      await say(c, "Listo, no se agendó nada.");
      return menu(c, "¿Te ayudo con algo más?");
    case "mis_turnos": return misTurnos(c);
    case "cx": return pedirCancelar(c, a[0]);
    case "cxok": return cancelar(c, a[0]);
    case "cxno": return menu(c, "Perfecto, tu turno sigue en pie.");
    case "rc": return confirmarAsistencia(c, a[0]);
    case "rx": return cancelar(c, a[0]);
    case "precios": return precios(c);
    case "secretaria":
      await say(c, "Listo, avisamos a la secretaría. Te responde por este " +
        "chat. Para volver al menú, escribí *menú*.");
      return {derivada: true};
    default: return menu(c, "Elegí una opción del menú:");
  }
};

module.exports = {procesar};
