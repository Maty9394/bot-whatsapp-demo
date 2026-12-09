const {FieldValue} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const wa = require("./wa");
const turnos = require("./turnos");
const {etiquetasDe, concordar} = require("./rubros");
const espera = require("./espera");
const ia = require("./ia");
const encuestas = require("./encuestas");

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
// Vocabulario del rubro de la empresa (turno/clase, peluquero/entrenador...).
const voc = (c) => {
  const e = etiquetasDe(c.emp);
  return {e, g: concordar(e), t: e.turno.s, ts: e.turno.p,
    pro: e.profesional.s, pros: e.profesional.p, sv: e.servicio.s};
};

const filasMenu = (c) => [
  {
    id: "turno",
    title: `${voc(c).e.turno.f ? "Reservar" : "Sacar"} ${voc(c).t}`,
  },
  {id: "mis_turnos", title: `Mis ${voc(c).ts}`.slice(0, 24)},
  {
    id: "precios",
    title: c.emp.obrasSociales ? "Precios y obras sociales" : "Precios",
  },
  {id: "secretaria", title: "Hablar con una persona"},
];

const titulo = (f) =>
  cap(DateTime.fromISO(f).setLocale("es").toFormat("cccc dd/MM"));
const plata = (n) => `$${n.toLocaleString("es-AR")}`;
const cuando = (c, ts) =>
  DateTime.fromMillis(ts.toMillis(), {zone: c.emp.zonaHoraria})
      .setLocale("es").toFormat("ccc dd/MM HH:mm");

const say = (c, msg) => wa.texto(c.phoneId, c.from, msg);
const menu = (c, intro) =>
  wa.lista(c.phoneId, c.from, intro, "Ver opciones", filasMenu(c));
const col = (c, nombre) =>
  c.db.collection(`empresas/${c.eid}/${nombre}`);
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
    col(c, "servicios").get(),
    col(c, "obrasSociales").where("aceptada", "==", true).get(),
  ]);
  const lineas = pr.docs.map((d) => {
    const p = d.data();
    return `• ${p.nombre} (${p.duracionMin} min): ${plata(p.precio)}`;
  });
  let texto = "*Precios*\n" +
    (lineas.join("\n") || "Consultanos por los precios.");
  if (c.emp.obrasSociales && !os.empty) {
    const obras = os.docs.map((d) => d.data().nombre).join(", ");
    texto += "\n\n*Obras sociales*\n" + obras;
  }
  await say(c, texto);
  return menu(c, "¿Te ayudo con algo más?");
};

const elegirServicio = async (c) => {
  const snap = await col(c, "servicios").get();
  const filas = snap.docs.slice(0, 10).map((d) => ({
    id: `pr|${d.id}`,
    title: d.data().nombre.slice(0, 24),
    description: `${d.data().duracionMin} min`,
  }));
  await wa.lista(c.phoneId, c.from,
      `¿Qué ${voc(c).sv} necesitás?`, "Elegir", filas);
};

const elegirDia = async (c, servicioId, profId) => {
  const [prof, servicio] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "servicios", servicioId),
  ]);
  const dias = await turnos.diasConTurnos(
      c.db, c.eid, prof, servicio, c.emp.zonaHoraria);
  if (!dias.length) {
    return wa.botones(c.phoneId, c.from,
        `No hay ${voc(c).ts} disponibles en los próximos días. ` +
        "Si querés, te avisamos apenas se libere uno.",
        [[`wl|${servicioId}|${profId}`, "Avisarme"], ["menu", "Volver"]]);
  }
  const filas = dias.map((f) => ({
    id: `dia|${servicioId}|${profId}|${f}`,
    title: titulo(f),
  }));
  await wa.lista(c.phoneId, c.from,
      `${cap(voc(c).t)} con ${prof.nombre}. ¿Qué día te queda bien?`,
      "Elegir día", filas);
};

const elegirProfesional = async (c, servicioId) => {
  const snap = await col(c, "profesionales")
      .where("serviciosIds", "array-contains", servicioId).get();
  const profs = snap.docs
      .map((d) => ({id: d.id, ...d.data()}))
      .filter((p) => p.activo);
  if (!profs.length) {
    return sinOpciones(c, `Por ahora no hay ${voc(c).pros} ` +
      `para ${voc(c).g.ese} ${voc(c).t}.`);
  }
  if (profs.length === 1) return elegirDia(c, servicioId, profs[0].id);
  const filas = profs.slice(0, 10).map((p) => ({
    id: `pf|${servicioId}|${p.id}`,
    title: p.nombre.slice(0, 24),
    description: p.especialidad,
  }));
  await wa.lista(c.phoneId, c.from,
      "¿Con quién querés atenderte?", "Elegir", filas);
};

const elegirHora = async (c, servicioId, profId, fecha) => {
  const [prof, servicio] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "servicios", servicioId),
  ]);
  const slots = await turnos.slotsDelDia(
      c.db, c.eid, prof, servicio, fecha, c.emp.zonaHoraria);
  if (!slots.length) {
    await say(c, "Ese día ya no tiene horarios. Elegí otro.");
    return elegirDia(c, servicioId, profId);
  }
  const filas = slots.slice(0, 10).map((h) => ({
    id: `hr|${servicioId}|${profId}|${fecha}|${h}`,
    title: h,
  }));
  await wa.lista(c.phoneId, c.from,
      `Horarios del ${titulo(fecha)}:`, "Elegir horario", filas);
};

const confirmar = async (c, servicioId, profId, fecha, hora) => {
  const [prof, servicio] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "servicios", servicioId),
  ]);
  await wa.botones(c.phoneId, c.from,
      `¿Confirmás ${voc(c).g.este} ${voc(c).t}?\n\n` +
      `*${servicio.nombre}* con ${prof.nombre}\n` +
      `${titulo(fecha)} a las ${hora}\n` +
      `Valor: ${plata(servicio.precio)}`,
      [[`ok|${servicioId}|${profId}|${fecha}|${hora}`, "Confirmar"],
        ["no", "Cancelar"]]);
};

// Antes de confirmar hace falta el nombre y, si la empresa trabaja con obras
// sociales, saber la cobertura (una sola vez por paciente).
const pedirNombreOConfirmar = async (c, servicioId, profId, fecha, hora) => {
  const pac = await col(c, "clientes").doc(c.from).get();
  if (pac.exists && pac.data().nombre) {
    return pedirObraOConfirmar(
        c, pac.data(), {servicioId, profId, fecha, hora});
  }
  await say(c, `¿A nombre de quién agendamos ${voc(c).g.el} ${voc(c).t}? ` +
    "Escribí nombre y apellido.");
  return {pendiente: {tipo: "nombre", servicioId, profId, fecha, hora}};
};

const confirmarCon = (c, p) =>
  confirmar(c, p.servicioId, p.profId, p.fecha, p.hora);

const pedirObraOConfirmar = async (c, pac, p) => {
  if (c.emp.obrasSociales !== true || pac.obraPreguntada === true ||
      pac.obraSocial) {
    return confirmarCon(c, p);
  }
  const os = await col(c, "obrasSociales").where("aceptada", "==", true).get();
  if (os.empty) return confirmarCon(c, p);
  const resto = `${p.servicioId}|${p.profId}|${p.fecha}|${p.hora}`;
  const filas = os.docs
      .sort((x, y) => x.data().nombre.localeCompare(y.data().nombre))
      .slice(0, 8)
      .map((d) => ({id: `os|${d.id}|${resto}`,
        title: d.data().nombre.slice(0, 24)}));
  filas.push({id: `os|part|${resto}`, title: "Particular",
    description: "Sin obra social"});
  filas.push({id: `os|otra|${resto}`, title: "Otra obra social"});
  await wa.lista(c.phoneId, c.from,
      "¿Tenés obra social? Elegí la tuya:", "Elegir", filas);
};

const guardarCliente = (c, datos) =>
  col(c, "clientes").doc(c.from).set(datos, {merge: true});

const pedirAfiliado = async (c, p) => {
  await say(c,
      "Escribí tu número de afiliado, o *omitir* si no lo tenés a mano.");
  return {pendiente: {...p, tipo: "afiliado"}};
};

// Eligio una obra social de la lista.
const elegirObra = async (c, obraId, servicioId, profId, fecha, hora) => {
  const p = {servicioId, profId, fecha, hora};
  if (obraId === "part") {
    await guardarCliente(c, {obraSocial: "", obraPreguntada: true});
    return confirmarCon(c, p);
  }
  if (obraId === "otra") {
    await say(c, "Escribí el nombre de tu obra social.");
    return {pendiente: {...p, tipo: "obraTexto"}};
  }
  const obra = (await col(c, "obrasSociales").doc(obraId).get()).data();
  if (!obra) return pedirObraOConfirmar(c, {}, p);
  await guardarCliente(c, {obraSocial: obra.nombre, obraPreguntada: true});
  return pedirAfiliado(c, p);
};

const agendar = async (c, servicioId, profId, fecha, hora) => {
  const [prof, servicio] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "servicios", servicioId),
  ]);
  const ok = await turnos.reservar(c.db, c.eid, {
    prof, servicio, fecha, hora,
    zona: c.emp.zonaHoraria, cliente: c.from,
  });
  if (!ok) {
    await say(c, "Ese horario ya no está disponible. Elegí otro.");
    return elegirHora(c, servicioId, profId, fecha);
  }
  await espera.cerrar(c.db, c.eid, c.from, servicioId);
  await say(c, `✅ *${cap(voc(c).t)} ${voc(c).g.confirmado}*\n\n` +
    `*${servicio.nombre}* con ${prof.nombre}\n` +
    `${titulo(fecha)} a las ${hora}\n${c.emp.direccion}\n\n` +
    `Si necesitás cancelar, entrá a *Mis ${voc(c).ts}*.`);
  return menu(c, "¿Te ayudo con algo más?");
};

// Alguien de la lista de espera acepto un horario que se libero.
const tomarLiberado = async (c, servicioId, profId, fecha, hora) => {
  const [prof, servicio] = await Promise.all([
    cargar(c, "profesionales", profId),
    cargar(c, "servicios", servicioId),
  ]);
  const libres = prof && servicio ? await turnos.slotsDelDia(
      c.db, c.eid, prof, servicio, fecha, c.emp.zonaHoraria) : [];
  if (!libres.includes(hora)) {
    await say(c, "Ese horario ya lo tomó otra persona. Seguimos avisándote " +
      "si se libera otro.");
    return menu(c, "¿Te ayudo con algo más?");
  }
  return pedirNombreOConfirmar(c, servicioId, profId, fecha, hora);
};

const misTurnos = async (c) => {
  const snap = await col(c, "turnos").where("clienteId", "==", c.from).get();
  const ahora = Date.now();
  const prox = snap.docs
      .map((d) => ({id: d.id, ...d.data()}))
      .filter((t) => ["reservado", "confirmado"].includes(t.estado) &&
        t.inicio.toMillis() > ahora)
      .sort((a, b) => a.inicio.toMillis() - b.inicio.toMillis())
      .slice(0, 10);
  if (!prox.length) return sinOpciones(c, `No tenés ${voc(c).ts} próximos.`);
  const filas = prox.map((t) => ({
    id: `cx|${t.id}`,
    title: cuando(c, t.inicio),
    description: `${t.servicioNombre} - ${t.profesionalNombre}`.slice(0, 72),
  }));
  await wa.lista(c.phoneId, c.from,
      `Tus ${voc(c).g.proximos} ${voc(c).ts}. ` +
      `Elegí ${voc(c).g.uno} si querés cancelar:`,
      "Ver opciones", filas);
};

const pedirCancelar = async (c, id) => {
  const t = await cargar(c, "turnos", id);
  if (!t || t.clienteId !== c.from) {
    return sinOpciones(c, `No encontré ${voc(c).g.ese} ${voc(c).t}.`);
  }
  await wa.botones(c.phoneId, c.from,
      `¿Cancelás ${t.servicioNombre} del ${cuando(c, t.inicio)}?`,
      [[`cxok|${id}`, "Sí, cancelar"], ["cxno", "No, mantener"]]);
};

const cancelar = async (c, id) => {
  const t = await cargar(c, "turnos", id);
  if (!t || t.clienteId !== c.from) {
    return sinOpciones(c, `No encontré ${voc(c).g.ese} ${voc(c).t}.`);
  }
  await col(c, "turnos").doc(id).update({
    estado: "cancelado",
    canceladoAt: FieldValue.serverTimestamp(),
  });
  await say(c, `Listo, cancelamos tu ${voc(c).t}.`);
  await espera.notificar(c.db, c.eid, c.emp, t, c.phoneId);
  return menu(c, "¿Te ayudo con algo más?");
};

const confirmarAsistencia = async (c, id) => {
  const t = await cargar(c, "turnos", id);
  if (!t || t.clienteId !== c.from) {
    return sinOpciones(c, `No encontré ${voc(c).g.ese} ${voc(c).t}.`);
  }
  if (t.estado === "cancelado") {
    const {g, t} = voc(c);
    return sinOpciones(c, `${cap(g.ese)} ${t} ya estaba ${g.cancelado}.`);
  }
  await col(c, "turnos").doc(id).update({
    estado: "confirmado",
    confirmadoAt: FieldValue.serverTimestamp(),
  });
  return say(c, "¡Gracias por confirmar! Te esperamos el " +
    `${cuando(c, t.inicio)} en ${c.emp.direccion}.`);
};

const procesar = async (c, msg, conv) => {
  if (!conv) {
    await say(c, c.emp.bienvenida);
    return menu(c, "¿En qué te puedo ayudar?");
  }

  const pide = ["menu", "menú"].includes(c.raw.toLowerCase());
  const tipo = conv.pendiente?.tipo;
  if (tipo === "nombre" && !c.opcion && !pide) {
    const nombre = c.raw.slice(0, 60);
    if (nombre.length < 3) {
      await say(c, "Escribí tu nombre y apellido, por favor.");
      return {pendiente: conv.pendiente};
    }
    await guardarCliente(c, {
      nombre,
      telefono: c.from,
      consentimientoAt: FieldValue.serverTimestamp(),
    });
    return pedirObraOConfirmar(c, {}, conv.pendiente);
  }
  if (tipo === "obraTexto" && !c.opcion && !pide) {
    const obra = c.raw.slice(0, 60).trim();
    if (obra.length < 2) {
      await say(c, "Escribí el nombre de tu obra social, por favor.");
      return {pendiente: conv.pendiente};
    }
    await guardarCliente(c, {obraSocial: obra, obraPreguntada: true});
    return pedirAfiliado(c, conv.pendiente);
  }
  if (tipo === "afiliado" && !c.opcion && !pide) {
    const n = c.raw.slice(0, 40).trim();
    if (!/^(omitir|no|-)$/i.test(n)) await guardarCliente(c, {afiliado: n});
    return confirmarCon(c, conv.pendiente);
  }

  const [accion, ...a] = c.opcion.split("|");
  switch (accion) {
    case "turno": return elegirServicio(c);
    case "pr": return elegirProfesional(c, a[0]);
    case "pf": return elegirDia(c, a[0], a[1]);
    case "dia": return elegirHora(c, a[0], a[1], a[2]);
    case "hr": return pedirNombreOConfirmar(c, a[0], a[1], a[2], a[3]);
    case "os": return elegirObra(c, a[0], a[1], a[2], a[3], a[4]);
    case "ok": return agendar(c, a[0], a[1], a[2], a[3]);
    case "no":
      await say(c, "Listo, no se agendó nada.");
      return menu(c, "¿Te ayudo con algo más?");
    case "wl":
      await espera.anotar(c.db, c.eid,
          {cliente: c.from, servicioId: a[0], profId: a[1]});
      await say(c,
          `Listo, te avisamos por acá apenas se libere un ${voc(c).t}.`);
      return menu(c, "¿Te ayudo con algo más?");
    case "we": return tomarLiberado(c, a[0], a[1], a[2], a[3]);
    case "mis_turnos": return misTurnos(c);
    case "cx": return pedirCancelar(c, a[0]);
    case "cxok": return cancelar(c, a[0]);
    case "cxno": return menu(c, `Perfecto, tu ${voc(c).t} sigue en pie.`);
    case "rc": return confirmarAsistencia(c, a[0]);
    case "rx": return cancelar(c, a[0]);
    case "ev": {
      const texto = await encuestas.registrarRespuesta(
          c.db, c.eid, c.emp, c.from, a[0], a[1]);
      if (!texto) return menu(c, "Ya registramos tu respuesta. ¡Gracias!");
      await say(c, texto);
      // Una mala experiencia pasa a una persona del equipo.
      if (a[1] === "1") return {derivada: true};
      return menu(c, "¿Te ayudo con algo más?");
    }
    case "norec":
      await col(c, "clientes").doc(c.from)
          .set({noRecontactar: true}, {merge: true});
      return say(c, "Listo, no te vamos a enviar más este tipo de avisos. " +
        "Si necesitás algo, escribinos cuando quieras.");
    case "precios": return precios(c);
    case "secretaria":
      await say(c, "Listo, avisamos al equipo. Te responden por este " +
        "chat. Para volver al menú, escribí *menú*.");
      return {derivada: true};
    default: {
      // Texto libre: si la empresa tiene el asistente con IA, responde él.
      if (!c.opcion && c.raw && !pide) {
        const r = await ia.responder(c);
        if (r?.menu) return menu(c, "Claro, elegí una opción:");
        if (r) return r;
      }
      return menu(c, "Elegí una opción del menú:");
    }
  }
};

module.exports = {procesar};
