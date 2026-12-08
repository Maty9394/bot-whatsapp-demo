// Vocabulario y datos de ejemplo por rubro. La base de datos usa siempre los
// mismos nombres (servicios, profesionales, clientes, turnos); lo que cambia
// es como se llaman para el cliente final y en el panel.
// `f: true` marca sustantivos femeninos, para concordar articulos.
const palabra = (s, p, f = false) => ({s, p, f});

const RUBROS = {
  consultorio: {
    nombre: "Consultorio / salud",
    etiquetas: {
      turno: palabra("turno", "turnos"),
      profesional: palabra("profesional", "profesionales"),
      servicio: palabra("práctica", "prácticas", true),
      cliente: palabra("paciente", "pacientes"),
    },
    obrasSociales: true,
    ejemplos: {
      servicios: [
        ["consulta", "Consulta", 30, 20000], ["control", "Control", 15, 12000],
      ],
      profesional: ["Profesional de ejemplo", "General"],
    },
  },
  saludmental: {
    nombre: "Psicología / fonoaudiología / terapias",
    etiquetas: {
      turno: palabra("sesión", "sesiones", true),
      profesional: palabra("profesional", "profesionales"),
      servicio: palabra("terapia", "terapias", true),
      cliente: palabra("paciente", "pacientes"),
    },
    obrasSociales: true,
    ejemplos: {
      servicios: [
        ["entrevista", "Primera entrevista", 60, 25000],
        ["sesion", "Sesión individual", 45, 22000],
      ],
      profesional: ["Profesional de ejemplo", "Psicología"],
    },
  },
  peluqueria: {
    nombre: "Peluquería / estética",
    etiquetas: {
      turno: palabra("turno", "turnos"),
      profesional: palabra("peluquero", "peluqueros"),
      servicio: palabra("servicio", "servicios"),
      cliente: palabra("cliente", "clientes"),
    },
    obrasSociales: false,
    ejemplos: {
      servicios: [
        ["corte", "Corte", 30, 12000], ["color", "Color", 90, 35000],
      ],
      profesional: ["Peluquero de ejemplo", "Corte y color"],
    },
  },
  gimnasio: {
    nombre: "Gimnasio / entrenamiento",
    etiquetas: {
      turno: palabra("clase", "clases", true),
      profesional: palabra("entrenador", "entrenadores"),
      servicio: palabra("actividad", "actividades", true),
      cliente: palabra("alumno", "alumnos"),
    },
    obrasSociales: false,
    ejemplos: {
      servicios: [
        ["funcional", "Funcional", 60, 8000],
        ["personal", "Personalizado", 45, 15000],
      ],
      profesional: ["Entrenador de ejemplo", "Entrenamiento"],
    },
  },
  otro: {
    nombre: "Otro",
    etiquetas: {
      turno: palabra("turno", "turnos"),
      profesional: palabra("profesional", "profesionales"),
      servicio: palabra("servicio", "servicios"),
      cliente: palabra("cliente", "clientes"),
    },
    obrasSociales: false,
    ejemplos: {
      servicios: [
        ["servicio1", "Servicio 1", 30, 10000],
        ["servicio2", "Servicio 2", 60, 20000],
      ],
      profesional: ["Profesional de ejemplo", ""],
    },
  },
};

const etiquetasDe = (emp) =>
  emp.etiquetas || RUBROS[emp.rubro]?.etiquetas || RUBROS.otro.etiquetas;

// Concordancia segun el genero del sustantivo del turno.
const concordar = (e) => {
  const f = e.turno.f;
  return {
    ese: f ? "esa" : "ese", este: f ? "esta" : "este",
    cancelado: f ? "cancelada" : "cancelado",
    confirmado: f ? "confirmada" : "confirmado",
    Confirmado: f ? "Confirmada" : "Confirmado",
    el: f ? "la" : "el", Tus: "Tus",
    proximos: f ? "próximas" : "próximos", uno: f ? "una" : "uno",
  };
};

module.exports = {RUBROS, etiquetasDe, concordar};
