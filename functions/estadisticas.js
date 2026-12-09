const {Timestamp} = require("firebase-admin/firestore");
const {DateTime} = require("luxon");
const {acceso, fallo, exigir} = require("./acceso");

// Estadisticas del consultorio para la solapa Estadisticas del panel.
//  - meses: ultimos 6 meses con turnos, asistencias, ausencias, cancelaciones,
//    ausentismo (ausentes sobre los que debian venir) e ingresos cobrados.
//  - ocupacion: por profesional, horas con turno sobre horas de atencion del
//    mes elegido (segun sus horarios semanales).
//  - inactivos: pacientes que vinieron alguna vez, no tienen turno futuro y
//    hace mas de DIAS_INACTIVO que no vienen.
const MES = /^\d{4}-(0[1-9]|1[0-2])$/;
const DIAS_INACTIVO = 60;
const MESES_ATRAS = 5; // el mes elegido y 5 anteriores
const OCUPAN = ["reservado", "confirmado", "asistio", "ausente"];

const aMin = (hhmm) => {
  const [h, m] = String(hhmm || "0:0").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
};

const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);

// Minutos de atencion de un profesional en un mes segun sus horarios.
const minutosOfrecidos = (horarios, ini, fin) => {
  let total = 0;
  for (let d = ini; d < fin; d = d.plus({days: 1})) {
    for (const h of horarios || []) {
      if (Number(h.dia) === d.weekday) {
        total += Math.max(0, aMin(h.hasta) - aMin(h.desde));
      }
    }
  }
  return total;
};

// Promedio de las respuestas de la encuesta (1 a 5) de los turnos del mes.
const satisfaccion = (turnos) => {
  const p = turnos.map((t) => t.encuesta?.puntaje).filter((x) => x >= 1);
  return {
    encuestas: p.length,
    satisfaccion: p.length ?
      Math.round(p.reduce((a, b) => a + b, 0) / p.length * 10) / 10 : null,
  };
};

const calcular = ({turnos, profesionales, mes, zona, ahora}) => {
  const base = DateTime.fromISO(`${mes}-01`, {zone: zona});
  const claveMes = (ms) => DateTime.fromMillis(ms, {zone: zona}).toFormat("yyyy-MM");

  const meses = [];
  for (let i = MESES_ATRAS; i >= 0; i--) {
    const m = base.minus({months: i}).toFormat("yyyy-MM");
    const delMes = turnos.filter((t) => claveMes(t.inicio) === m);
    const cuenta = (e) => delMes.filter((t) => t.estado === e).length;
    const asistio = cuenta("asistio");
    const ausente = cuenta("ausente");
    meses.push({
      mes: m,
      turnos: delMes.filter((t) => t.estado !== "cancelado").length,
      asistio, ausente, cancelado: cuenta("cancelado"),
      ausentismo: pct(ausente, asistio + ausente),
      ...satisfaccion(delMes),
      ingresos: delMes.filter((t) => t.estado !== "cancelado" && t.pagado === true)
          .reduce((a, t) => a + (t.pagoMonto || 0), 0),
    });
  }

  const ini = base;
  const fin = base.plus({months: 1});
  const delMes = turnos.filter((t) => t.inicio >= ini.toMillis() &&
    t.inicio < fin.toMillis() && OCUPAN.includes(t.estado));
  const ocupacion = profesionales.map((p) => {
    const ofrecidos = minutosOfrecidos(p.horarios, ini, fin);
    const usados = delMes.filter((t) => t.profesionalId === p.id)
        .reduce((a, t) => a + Math.max(0, (t.fin - t.inicio) / 60000), 0);
    return {
      profesionalId: p.id, nombre: p.nombre || "Profesional",
      horasOfrecidas: Math.round(ofrecidos / 6) / 10,
      horasConTurno: Math.round(usados / 6) / 10,
      ocupacion: pct(usados, ofrecidos),
    };
  }).sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));

  // Pacientes que dejaron de venir.
  const porPaciente = new Map();
  for (const t of turnos) {
    const x = porPaciente.get(t.clienteId) || {ultima: 0, futuro: false};
    if (t.estado === "asistio") x.ultima = Math.max(x.ultima, t.inicio);
    if (["reservado", "confirmado"].includes(t.estado) && t.inicio > ahora) {
      x.futuro = true;
    }
    porPaciente.set(t.clienteId, x);
  }
  const corte = ahora - DIAS_INACTIVO * 86400000;
  const inactivos = [...porPaciente.entries()]
      .filter(([, x]) => x.ultima > 0 && x.ultima < corte && !x.futuro)
      .map(([tel, x]) => ({
        clienteId: tel, ultima: x.ultima,
        dias: Math.floor((ahora - x.ultima) / 86400000),
      }))
      .sort((a, b) => a.ultima - b.ultima).slice(0, 50);

  return {meses, ocupacion, inactivos, diasInactivo: DIAS_INACTIVO};
};

const estadisticas = async (db, uid, d) => {
  const {eid, emp, yo} = await acceso(db, uid, d);
  exigir(yo, "admin");
  const mes = String(d.mes || "");
  if (!MES.test(mes)) throw fallo("invalid-argument", "El mes no es válido.");
  const zona = emp.zonaHoraria;
  const base = DateTime.fromISO(`${mes}-01`, {zone: zona});
  // Para detectar inactivos se miran 6 meses, o hasta hoy si es mas reciente.
  const desde = base.minus({months: MESES_ATRAS});
  const [ts, ps] = await Promise.all([
    db.collection(`empresas/${eid}/turnos`)
        .where("inicio", ">=", Timestamp.fromMillis(desde.toMillis())).get(),
    db.collection(`empresas/${eid}/profesionales`).get(),
  ]);
  const turnos = ts.docs.map((x) => {
    const t = x.data();
    return {
      ...t, id: x.id, inicio: t.inicio.toMillis(), fin: t.fin.toMillis(),
    };
  });
  const profesionales = ps.docs.map((x) => ({id: x.id, ...x.data()}))
      .filter((p) => p.activo !== false);
  const r = calcular({turnos, profesionales, mes, zona, ahora: Date.now()});

  const nombres = {};
  await Promise.all(r.inactivos.map(async (x) => {
    const c = await db.doc(`empresas/${eid}/clientes/${x.clienteId}`).get();
    nombres[x.clienteId] = c.data()?.nombre || "";
  }));
  r.inactivos = r.inactivos.map((x) => ({...x, nombre: nombres[x.clienteId]}));
  return r;
};

module.exports = {estadisticas, calcular};
