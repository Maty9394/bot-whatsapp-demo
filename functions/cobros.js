const {FieldValue, Timestamp} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const {acceso, fallo, exigir, rolDe} = require("./acceso");

// Cobros por sesion y liquidacion a los profesionales. El cobro se anota
// sobre el turno (pagado, pagoMonto, pagoMedio); la liquidacion de cada
// profesional se define en su ficha:
//   {tipo: "porcentaje", valor: 60}  el profesional se lleva el 60% de lo
//                                    cobrado y el resto es del consultorio.
//   {tipo: "alquiler", valor: 150000} el profesional cobra todo y paga un
//                                    alquiler fijo por mes al consultorio.
const MEDIOS = ["efectivo", "transferencia", "tarjeta", "obra social", "otro"];
// Medio especial: descuenta una sesion de un pack prepago del paciente.
const PACK = "pack";
const MAX_SESIONES_PACK = 100;
const MAX_MONTO = 100000000;
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;

const cargarTurno = async (db, eid, id) => {
  const d = await db.doc(`empresas/${eid}/turnos/${id}`).get();
  return d.exists ? {id: d.id, ...d.data()} : null;
};

// Anota (o deshace) el cobro de un turno.
const registrarPago = async (db, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin", "recepcion");
  const t = await cargarTurno(db, eid, String(d.turnoId || "-"));
  if (!t) throw fallo("not-found", "No encontramos ese turno.");
  const ref = db.doc(`empresas/${eid}/turnos/${t.id}`);
  if (d.deshacer === true) {
    await db.runTransaction(async (tx) => {
      // Lecturas antes que escrituras (lo exige Firestore).
      const pack = t.pagoPackId ?
        await tx.get(db.doc(`empresas/${eid}/packs/${t.pagoPackId}`)) : null;
      if (pack?.exists) {
        tx.update(pack.ref, {
          usadas: Math.max(0, (pack.data().usadas || 0) - 1), activo: true,
        });
      }
      tx.update(ref, {
        pagado: false, pagoMonto: FieldValue.delete(),
        pagoMedio: FieldValue.delete(), pagoAt: FieldValue.delete(),
        pagoPackId: FieldValue.delete(),
      });
    });
    return {ok: true};
  }
  if (t.estado === "cancelado") {
    throw fallo("failed-precondition", "Ese turno está cancelado.");
  }
  if (d.medio === PACK) {
    if (t.pagado === true) {
      throw fallo("failed-precondition", "Ese turno ya está cobrado.");
    }
    const usado = await db.runTransaction(async (tx) => {
      const q = await tx.get(db.collection(`empresas/${eid}/packs`)
          .where("clienteId", "==", t.clienteId).where("activo", "==", true));
      const pack = q.docs
          .filter((x) => (x.data().usadas || 0) < x.data().sesiones)
          .sort((a, b) => (a.data().creadoAt?.toMillis?.() || 0) -
            (b.data().creadoAt?.toMillis?.() || 0))[0];
      if (!pack) return null;
      const p = pack.data();
      const usadas = (p.usadas || 0) + 1;
      tx.update(pack.ref, {usadas, activo: usadas < p.sesiones});
      const valor = Math.round((p.monto || 0) / p.sesiones);
      tx.update(ref, {
        pagado: true, pagoMonto: valor, pagoMedio: PACK, pagoPackId: pack.id,
        pagoAt: FieldValue.serverTimestamp(), pagoPor: uid,
      });
      return {packId: pack.id, valor, restan: p.sesiones - usadas};
    });
    if (!usado) {
      throw fallo("failed-precondition",
          "El paciente no tiene sesiones prepagas disponibles.");
    }
    return {ok: true, ...usado};
  }
  const monto = Number(d.monto);
  if (!Number.isFinite(monto) || monto < 0 || monto > MAX_MONTO) {
    throw fallo("invalid-argument", "El monto no es válido.");
  }
  const medio = String(d.medio || "");
  if (!MEDIOS.includes(medio)) {
    throw fallo("invalid-argument", "Elegí cómo se pagó.");
  }
  await ref.update({
    pagado: true, pagoMonto: Math.round(monto), pagoMedio: medio,
    pagoAt: FieldValue.serverTimestamp(), pagoPor: uid,
  });
  return {ok: true};
};

// Vende un pack de sesiones prepagas a un paciente. El dinero entra al
// venderlo; al usar cada sesion se anota el valor proporcional en el turno.
const venderPack = async (db, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin", "recepcion");
  const tel = String(d.clienteId || "");
  const cli = await db.doc(`empresas/${eid}/clientes/${tel}`).get();
  if (!cli.exists) throw fallo("not-found", "No encontramos al paciente.");
  const sesiones = Number(d.sesiones);
  if (!Number.isInteger(sesiones) || sesiones < 1 ||
      sesiones > MAX_SESIONES_PACK) {
    throw fallo("invalid-argument",
        `Las sesiones deben ser entre 1 y ${MAX_SESIONES_PACK}.`);
  }
  const monto = Number(d.monto);
  if (!Number.isFinite(monto) || monto < 0 || monto > MAX_MONTO) {
    throw fallo("invalid-argument", "El monto no es válido.");
  }
  const medio = String(d.medio || "");
  if (!MEDIOS.includes(medio)) {
    throw fallo("invalid-argument", "Elegí cómo se pagó.");
  }
  const ref = db.collection(`empresas/${eid}/packs`).doc();
  await ref.set({
    clienteId: tel, sesiones, usadas: 0, monto: Math.round(monto), medio,
    activo: true, creadoAt: FieldValue.serverTimestamp(), creadoPor: uid,
  });
  return {ok: true, id: ref.id};
};

// Anula un pack que todavia no se uso (por una carga equivocada).
const anularPack = async (db, uid, d) => {
  const {eid, yo} = await acceso(db, uid, d);
  exigir(yo, "admin", "recepcion");
  const ref = db.doc(`empresas/${eid}/packs/${String(d.packId || "-")}`);
  const p = await ref.get();
  if (!p.exists) throw fallo("not-found", "No encontramos ese pack.");
  if ((p.data().usadas || 0) > 0) {
    throw fallo("failed-precondition",
        "Ese pack ya tiene sesiones usadas, no se puede anular.");
  }
  await ref.delete();
  return {ok: true};
};

// Valida y limpia la forma de liquidar que se guarda en el profesional.
const liquidacionValida = (l) => {
  if (!l || !l.tipo) return null;
  const valor = Number(l.valor);
  if (l.tipo === "porcentaje" && valor >= 0 && valor <= 100) {
    return {tipo: "porcentaje", valor};
  }
  if (l.tipo === "alquiler" && valor >= 0 && valor <= MAX_MONTO) {
    return {tipo: "alquiler", valor: Math.round(valor)};
  }
  return null;
};

const suma = (xs, f) => xs.reduce((a, x) => a + f(x), 0);

// Calcula el resumen de un mes a partir de los turnos del mes.
//  - realizadas: turnos con estado "asistio".
//  - facturado: precio de lo realizado.
//  - cobrado: lo anotado como pago, aun si fue un anticipo de un turno que
//    todavia no se hizo (no cuenta lo cancelado).
//  - pendiente: realizado y sin cobrar.
const calcular = (turnos, profesionales) => {
  const porProf = new Map(profesionales.map((p) => [p.id, p]));
  const ids = new Set(turnos.map((t) => t.profesionalId));
  profesionales.forEach((p) => ids.add(p.id));

  const filas = [...ids].map((id) => {
    const p = porProf.get(id);
    const mios = turnos.filter((t) => t.profesionalId === id &&
      t.estado !== "cancelado");
    const hechos = mios.filter((t) => t.estado === "asistio");
    const cobrados = mios.filter((t) => t.pagado === true);
    const facturado = suma(hechos, (t) => t.precio || 0);
    const cobrado = suma(cobrados, (t) => t.pagoMonto || 0);
    const pendiente = suma(hechos.filter((t) => t.pagado !== true),
        (t) => t.precio || 0);
    const liq = liquidacionValida(p?.liquidacion);
    let alProfesional = null;
    let alConsultorio = null;
    if (liq?.tipo === "porcentaje") {
      alProfesional = Math.round(cobrado * liq.valor / 100);
      alConsultorio = cobrado - alProfesional;
    } else if (liq?.tipo === "alquiler") {
      alProfesional = cobrado;
      alConsultorio = liq.valor;
    }
    return {
      profesionalId: id, nombre: p?.nombre || mios[0]?.profesionalNombre ||
        "Sin profesional", sesiones: hechos.length, facturado, cobrado,
      pendiente, liquidacion: liq, alProfesional, alConsultorio,
    };
  }).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));

  const total = (campo) => suma(filas, (f) => f[campo] || 0);
  return {
    filas,
    totales: {
      sesiones: total("sesiones"), facturado: total("facturado"),
      cobrado: total("cobrado"), pendiente: total("pendiente"),
      alProfesional: total("alProfesional"),
      alConsultorio: total("alConsultorio"),
    },
  };
};

// Resumen del mes para la solapa Gestion del panel. `mes` es "AAAA-MM".
const resumenGestion = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  const mes = String(d.mes || "");
  if (!MES.test(mes)) throw fallo("invalid-argument", "El mes no es válido.");
  const ini = DateTime.fromISO(`${mes}-01`, {zone: emp.zonaHoraria});
  const fin = ini.plus({months: 1});

  const [ts, ps] = await Promise.all([
    db.collection(`empresas/${eid}/turnos`)
        .where("inicio", ">=", Timestamp.fromMillis(ini.toMillis()))
        .where("inicio", "<", Timestamp.fromMillis(fin.toMillis())).get(),
    db.collection(`empresas/${eid}/profesionales`).get(),
  ]);
  let turnos = ts.docs.map((x) => ({id: x.id, ...x.data()}));
  let profesionales = ps.docs.map((x) => ({id: x.id, ...x.data()}));
  // Un profesional ve solo su propia liquidacion.
  if (rolDe(yo) === "profesional") {
    turnos = turnos.filter((t) => t.profesionalId === yo.profesionalId);
    profesionales = profesionales.filter((p) => p.id === yo.profesionalId);
  }
  const r = calcular(turnos, profesionales);

  // Sesiones hechas que todavia no se cobraron, para cobrarlas desde ahi.
  const pend = turnos.filter((t) => t.estado === "asistio" &&
    t.pagado !== true).sort((a, b) =>
    a.inicio.toMillis() - b.inicio.toMillis()).slice(0, 100);
  const nombres = {};
  await Promise.all([...new Set(pend.map((t) => t.clienteId))].map(
      async (tel) => {
        const c = await db.doc(`empresas/${eid}/clientes/${tel}`).get();
        nombres[tel] = c.data()?.nombre || "";
      }));
  return {
    ...r,
    pendientes: pend.map((t) => ({
      turnoId: t.id, clienteId: t.clienteId,
      cliente: nombres[t.clienteId] || `+${t.clienteId}`,
      servicio: t.servicioNombre, profesional: t.profesionalNombre,
      precio: t.precio || 0, inicio: t.inicio.toMillis(),
    })),
  };
};

module.exports = {
  registrarPago, venderPack, anularPack, resumenGestion, calcular, liquidacionValida, MEDIOS,
};
