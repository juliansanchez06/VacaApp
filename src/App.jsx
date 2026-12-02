import React, { useState, useMemo, useEffect, useRef, useCallback, createContext, useContext } from "react";

// ─── Micro store (Zustand-like) + localStorage persist ───────────────────────
const LS_KEY = "soypekun_store_v2";

function loadFromLS(userEmail) {
  try {
    const data = JSON.parse(localStorage.getItem(LS_KEY) || "null");
    if (!data) return null;
    // Si pedimos datos de un usuario específico, SOLO devolver si el localStorage
    // está firmado con ese mismo email. Si no tiene firma (datos viejos) o es de
    // otro usuario, lo ignoramos para no mezclar campos.
    if (userEmail) {
      if (!data.__owner || data.__owner !== userEmail) return null;
    }
    return data;
  } catch { return null; }
}
function saveToLS(state, userEmail) {
  try {
    // Solo guardar los datos del campo, no UI state
    const toSave = {
      global: state.global, gastos: state.gastos,
      campoCria: state.campoCria, campoRecria: state.campoRecria,
      campoTerminacion: state.campoTerminacion, campoPastaje: state.campoPastaje,
      campo: state.campo, simulaciones: state.simulaciones,
      __owner: userEmail || state.__userEmail || null,
      savedAt: Date.now(),
    };
    localStorage.setItem(LS_KEY, JSON.stringify(toSave));
  } catch (e) { console.warn("localStorage write failed:", e); }
}

// Cola de operaciones pendientes para sync offline
const QUEUE_KEY = "soypekun_pending_queue";
function loadQueue() { try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]"); } catch { return []; } }
function saveQueue(q) { try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch {} }

let pendingQueue = loadQueue();

function enqueueSync(userEmail, state) {
  // Reemplazar cualquier operación previa del mismo usuario (última escritura gana)
  pendingQueue = pendingQueue.filter(op => op.userEmail !== userEmail);
  pendingQueue.push({ userEmail, state, timestamp: Date.now() });
  saveQueue(pendingQueue);
}

async function flushQueue() {
  if (pendingQueue.length === 0) return;
  const ops = [...pendingQueue];
  pendingQueue = [];
  saveQueue([]);
  for (const op of ops) {
    try {
      await guardarEstadoData(op.userEmail, op.state);
      console.log("✅ Sync offline → Firestore para", op.userEmail);
    } catch (e) {
      // Re-encolar si falla
      pendingQueue.push(op);
      saveQueue(pendingQueue);
      console.warn("❌ Sync failed, re-enqueued:", e.message);
    }
  }
}

// Detectar cuando vuelve la conexión y hacer flush automático
if (typeof window !== "undefined") {
  window.addEventListener("online", () => {
    console.log("🌐 Conexión restaurada — sincronizando...");
    flushQueue();
  });
}

function createStore(init) {
  let state = {};
  const listeners = new Set();
  const setState = (partial) => {
    state = { ...state, ...(typeof partial === "function" ? partial(state) : partial) };
    listeners.forEach(fn => fn(state));
  };
  const getState = () => state;
  const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  state = init(setState, getState);
  return { getState, setState, subscribe };
}
function useStore(store, selector = s => s) {
  const [slice, setSlice] = useState(() => selector(store.getState()));
  useEffect(() => {
    const unsub = store.subscribe(s => setSlice(selector(s)));
    return unsub;
  }, [store, selector]);
  return slice;
}
import { initializeApp } from "firebase/app";
import {
  getAuth,
  setPersistence,
  browserLocalPersistence,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  onAuthStateChanged,
  signOut,
  sendPasswordResetEmail,
} from "firebase/auth";
import {
  getFirestore,
  doc, setDoc, getDoc,
} from "firebase/firestore";
import { PieChart, Pie, Cell, Tooltip as RTooltip, ResponsiveContainer, BarChart, Bar, XAxis, YAxis, CartesianGrid, Legend } from "recharts";
import { DollarSign, Calculator, TrendingUp, ArrowLeft, Wheat, Scale, Zap, Map, BarChart2, Plus, Minus, RefreshCw } from "lucide-react";

// Fecha de HOY (YYYY-MM-DD) en la zona horaria del usuario. toISOString() da la fecha UTC:
// en Argentina, de 21 a 24 h ya devolvía el día siguiente (cortes de cobro con un día de más).
const hoyLocalISO = (d = new Date()) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

// ── Firebase init ─────────────────────────────────────────────────────────────
const firebaseConfig = {
  apiKey: "AIzaSyAt_J0nsKI_9X69jgr_Q8R2z-KbO875nhg",
  authDomain: "vacaapp-ff72a.firebaseapp.com",
  projectId: "vacaapp-ff72a",
  storageBucket: "vacaapp-ff72a.firebasestorage.app",
  messagingSenderId: "1089865872169",
  appId: "1:1089865872169:web:836d34d16ef365a7563d38",
};
const firebaseApp = initializeApp(firebaseConfig);
const auth = getAuth(firebaseApp);
const db   = getFirestore(firebaseApp);
// Deshabilitar heartbeat y analytics automáticos que causan errores 404
try {
  firebaseApp.automaticDataCollectionEnabled = false;
} catch(e) {}

setPersistence(auth, browserLocalPersistence).catch(console.error);

// ── Guardar / cargar estado en Firestore (con soporte offline) ───────────────
// Función pura que guarda datos en Firestore
async function guardarEstadoData(userEmail, payload) {
  const key = userEmail.replace(/\./g, "_").replace(/@/g, "_at_");
  const ref = doc(db, "usuarios", key);
  await setDoc(ref, payload, { merge: true });
}

// Guarda todos los datos del store — funciona offline (encola si no hay internet)
async function guardarEstado(userEmail) {
  if (!userEmail || !db) {
    console.error("❌ guardarEstado: userEmail o db nulo", { userEmail, db });
    throw new Error("Sin usuario o base de datos");
  }
  const s = vacaStore.getState();
  const payload = {
    global:           s.global,
    gastos:           s.gastos,
    campoCria:        s.campoCria,
    campoRecria:      s.campoRecria,
    campoTerminacion: s.campoTerminacion,
    campoPastaje:     s.campoPastaje,
    campo:            s.campo,
    movimientos:      s.movimientos,
    simulaciones:     s.simulaciones,
    anoGanaderoActual: s.anoGanaderoActual,
    historialAnos:    s.historialAnos,
    savedAt:          new Date().toISOString(),
  };

  // Siempre guardar en localStorage (disponible offline)
  saveToLS(payload, userEmail);

  // Si hay internet → guardar en Firestore directo
  if (navigator.onLine) {
    try {
      const key = userEmail.replace(/\./g, "_").replace(/@/g, "_at_");
      console.log("🔵 Escribiendo en Firestore:", `usuarios/${key}`);
      const ref = doc(db, "usuarios", key);
      await setDoc(ref, payload, { merge: true });
      const snap = await getDoc(ref);
      if (snap.exists()) {
        console.log("✅ Verificado en Firestore - savedAt:", snap.data().savedAt);
      }
    } catch(e) {
      // Si falla el write online, encolar para después
      console.warn("⚠️ Firestore write failed, encolando para sync:", e.message);
      enqueueSync(userEmail, payload);
    }
  } else {
    // Sin internet → encolar para cuando vuelva la conexión
    console.log("📴 Sin conexión — guardado localmente, sync pendiente");
    enqueueSync(userEmail, payload);
  }
}

// Carga el estado desde Firestore con fallback a localStorage cuando offline
async function cargarEstado(userEmail, intentos = 3) {
  if (!userEmail || !db) return false;
  const key = userEmail.replace(/\./g, "_").replace(/@/g, "_at_");
  const ref = doc(db, "usuarios", key);

  function applyData(data) {
    const s = vacaStore.getState();
    if (data.global)            s.setGlobal(data.global);
    if (data.gastos)            s.setGastos(data.gastos);
    if (data.campoCria)         s.setCampoCria(data.campoCria);
    if (data.campoRecria)       s.setCampoRecria(data.campoRecria);
    if (data.campoTerminacion)  s.setCampoTerminacion(data.campoTerminacion);
    if (data.campoPastaje)      s.setCampoPastaje(data.campoPastaje);
    if (data.campo)             s.setCampo(data.campo);
    if (data.movimientos)       vacaStore.setState({ movimientos: data.movimientos });
    if (data.simulaciones)      vacaStore.setState({ simulaciones: data.simulaciones });
    if (data.historialAnos)     vacaStore.setState({ historialAnos: data.historialAnos });
    if (data.anoGanaderoActual) vacaStore.setState({ anoGanaderoActual: data.anoGanaderoActual });
    vacaStore.setState({ firestoreCargado: true, __dataVersion: 3 });
  }

  // Aplica el estado vacío (campo en cero) — para usuarios nuevos
  function aplicarVacio() {
    const v = getEstadoVacio();
    const s = vacaStore.getState();
    s.setCampoCria(v.campoCria);
    s.setCampoRecria(v.campoRecria);
    s.setCampoTerminacion(v.campoTerminacion);
    s.setCampoPastaje(v.campoPastaje);
    s.setCampo(v.campo);
    vacaStore.setState({ movimientos: [], simulaciones: [], historialAnos: {} });
    vacaStore.setState({ firestoreCargado: true });
  }

  // Sin internet → usar localStorage (solo si es del mismo usuario)
  if (!navigator.onLine) {
    const lsData = loadFromLS(userEmail);
    if (lsData) {
      console.log("📴 Sin conexión — cargando desde localStorage");
      applyData(lsData);
      return true;
    }
    // Sin internet y sin datos locales propios → arrancar vacío
    aplicarVacio();
    return true;
  }

  for (let i = 0; i < intentos; i++) {
    try {
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        // Usuario nuevo: no tiene datos en la nube. Arrancar en cero.
        // (No usar localStorage acá porque podría ser de otro usuario del mismo equipo)
        console.log("👤 Usuario nuevo — arrancando con campo vacío");
        aplicarVacio();
        return true;
      }
      const data = snap.data();
      applyData(data);
      saveToLS(data, userEmail);
      return true;
    } catch (err) {
      if (i < intentos - 1) {
        await new Promise(r => setTimeout(r, 1500 * (i + 1)));
      } else {
        const lsData = loadFromLS(userEmail);
        if (lsData) {
          console.warn("⚠️ Firestore no disponible, usando localStorage:", err.message);
          applyData(lsData);
          return true;
        }
        console.warn("❌ cargarEstado falló:", err.message);
        return false;
      }
    }
  }
  return false;
}


// Estado inicial en CERO para usuarios nuevos (sin datos cargados de tu campo)
function getEstadoVacio() {
  return {
    campoCria: {
      vacas: 0, vaquillonas1: 0, vaquillonas2: 0, toros: 0, vacias: 0,
      vacaCut: 0, vaqRechazo: 0,
      pctMortandadCria: 2, pctMachos: 50, pctReposicion: 70,
      pesoVacaDescarte: 380, gdpTernero: 1.0,
      ciclos: [{
        id: "ciclo_1", servicio: "primavera",
        paricionMes: 9, paricionAnio: new Date().getMonth() >= 9 ? new Date().getFullYear() : new Date().getFullYear() - 1,
        mesesDestete: 6, pctPreniez: 85, pctDestete: 75, pesoDesteteKg: 187,
        ternerosAlPie: 0, pctMachos: 50, estado: "al_pie",
        ternerosDestetados: 0, machosDestetados: 0, hembrasDestetadas: 0, fechaDesteReal: null,
      }],
    },
    campoRecria: {
      ternerosLiquidaMachos: 0, ternerosLiquidaHembras: 0,
      ternerosCompraMachos: 0, ternerosCompraHembras: 0,
      novillos: 0, vaquillonaRecria: 0, mej: 0, machosEnteros: 0,
      pctMortandadRecria: 2, gdpNovilloInv: 0.5, gdpVaquillonaDesc: 0.5,
      precioCompraKgRecria: 0, pesoEntradaRecria: 180, cabCompradasRecria: 0,
    },
    campoTerminacion: {
      novillosCampo: 0, novillosFeedlot: 0,
      mejTerminacion: 0, vacaEngorde: 0, vaqEngorde: 0,
      pesoPromedioKg: 420, diasRestantes: 45,
      costoComidaDia: 4500, costoHoteleriaDia: 800,
      pctMortandadFeedlot: 2, gdpNovilloFaena: 1.1,
      novillosHilton: 0, novillosUE481: 0,
    },
    campoPastaje: { tropas: [], periodos: [], terceros: [], precios: {}, precioNov: 0 },
    movimientos: [],
    simulaciones: [],
  };
}

// ── Emails autorizados ────────────────────────────────────────────────────────
const EMAILS_AUTORIZADOS = [
  "juliansanchez06@gmail.com",
];

// ── DEV BYPASS — DESACTIVADO en producción ───────────────────────────────
const DEV_BYPASS = false;
const DEV_USER   = { email: "juliansanchez06@gmail.com" };

// ── Magic link settings removed — usando email+contraseña ────────────────────



// ─── Logo (embedded) ─────────────────────────────────────────────────────────
const LOGO_B64 = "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";
const LOGO_LOGIN_B64 = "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AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJRJCJCYcQAEAAAAAAAAAAAAAAAAAAAAAAASBAJIAAAAAAAAAAAACQEoBLICAAAAAAAAAAAAAAAAAAEJAASgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEokhEhMOIACAAAAAAAAAAAAAAAAAAAAABIBIShkEsAQAAgAAAAAAABKJIJCYQyCWQEAAAAAAAAAAAAAAAAAAI0kABKAAAAAAABCQAAAASgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACQIJIAAAAAAAAAAAASiSESEuIACAAAAAAAAAAAAAAAAAAAAABJJxJCdpZA3ICEkAAAAAAAAAAAAAAAAEkAACQIAAAAAAAAAAAAAAAAAAAAAAAQkAAQAAkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJAkEIkJcQAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAEgQCSAAAAAAAAAAAAnYAgCQQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEgQAAAAAAAAAAAAAAAJgAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADkAAl//2Q==";


// ═══════════════════════════════════════════════════════════════════════════
// STORE GLOBAL — Estado centralizado (Pilares 1, 2 y 3)
// ═══════════════════════════════════════════════════════════════════════════
function getAnoGanadero() {
  const h = new Date(); const m = h.getMonth(); const a = h.getFullYear();
  return m >= 6 ? `${a}/${a+1}` : `${a-1}/${a}`;
}

const vacaStore = createStore((set, get) => ({
  // ── Cotizaciones globales (sincronizadas en todos los simuladores) ──────────
  global: {
    inmagVientres:      10,
    inmagInvernada:     8,
    precioNovilloInmag: 1800,
    precioInvernada:    1600,  // $/kg — precio ternero/invernada (menor que novillo gordo)
    inflacionMensual:   4,
    dolar:              1420,
    tasaDescuento:      8,
    tasaOportunidadUSD: 5,    // % anual en USD — referencia plazo fijo / LECAP en USD
    valorCabPromedio:   1500000, // $ valor promedio de cabeza para costo oportunidad
    retencionCarne:     5,    // % derechos de exportación carne novillo (vaca = 0%)
    pctComercializacion: 4,   // % comisión + flete + guías sobre ventas de hacienda
    alquilerKgHaAnio:    0,    // costo oportunidad tierra: kg novillo/ha/año (alquiler equivalente zona)
  },
  gastos: {
    fleteCompraOn: false, kmCompra: 370, precioKmCompra: 3500,
    fleteVentaOn:  false, kmVenta:  300, precioKmVenta:  3500,
    comisionCompraOn: true, comisionCompra: 3,
    comisionVentaOn:  true, comisionVenta:  3,
  },
  // ── Stock del campo (arranca en CERO — datos reales vienen de Firestore por usuario) ──
  campoCria: {
    vacas: 0, vaquillonas1: 0, vaquillonas2: 0, toros: 0, vacias: 0,
    vacaCut: 0, vaqRechazo: 0,
    pctMortandadCria: 2,
    pctMachos: 50, pctReposicion: 70,
    pesoVacaDescarte: 380,
    gdpTernero: 1.0,
    ciclos: [
      {
        id: "ciclo_1",
        servicio: "primavera",
        paricionMes: 9,
        paricionAnio: new Date().getMonth() >= 9 ? new Date().getFullYear() : new Date().getFullYear() - 1,
        mesesDestete: 6,
        pctPreniez: 85,
        pctDestete: 75,
        pesoDesteteKg: 187,
        ternerosAlPie: 0,
        pctMachos: 50,
        estado: "al_pie",
        ternerosDestetados: 0,
        fechaDesteReal: null,
      }
    ],
  },
  campoRecria: {
    ternerosLiquidaMachos: 0, ternerosLiquidaHembras: 0,
    ternerosCompraMachos: 0,  ternerosCompraHembras: 0,
    novillos: 0, vaquillonaRecria: 0, mej: 0,
    pctMortandadRecria: 2,
    gdpNovilloInv: 0.5, gdpVaquillonaDesc: 0.5,
    precioCompraKgRecria: 0,
    pesoEntradaRecria:    180,
    cabCompradasRecria:   0,
  },
  campoTerminacion: {
    novillosCampo: 0, novillosFeedlot: 0,
    mejTerminacion: 0, vacaEngorde: 0, vaqEngorde: 0,
    pesoPromedioKg: 420, diasRestantes: 45,
    costoComidaDia: 4500, costoHoteleriaDia: 800,
    pctMortandadFeedlot: 2, gdpNovilloFaena: 1.1,
    // Exportación
    novillosHilton: 0,       // cab Cuota Hilton (pasto, tipificación EUROP)
    novillosUE481: 0,        // cab UE 481 (feedlot certificado, mín 100 días)
    // Hilton
    hiltonPesoEntrada: 380,  // kg vivo al inicio de terminación
    hiltonDias: 120,         // días de terminación a pasto
    hiltonGdp: 0.7,          // kg/día GDP a pasto
    hiltonRendRes: 60,       // % rendimiento a res (58-62%)
    hiltonPrecioUSDton: 8000,// USD/ton res con hueso (Cuota Hilton premium)
    hiltonCostoPasto: 0,     // $/cab/mes costo verdeo/pastura (0 = campo propio)
    hiltonCertSenasa: 5000,  // $/cab certificación SENASA
    // UE 481
    ue481PesoEntrada: 340,   // kg vivo al ingreso feedlot
    ue481Dias: 100,          // días mínimo en feedlot
    ue481Gdp: 1.1,           // kg/día en feedlot
    ue481RendRes: 58,        // % rendimiento a res
    ue481PrecioUSDton: 7000, // USD/ton res con hueso UE
    ue481RacionKgDia: 8,     // kg MS/cab/día
    ue481PrecioRacionTon: 80000, // $/ton de ración
    ue481Hoteleria: 0,       // $/cab/día si es feedlot externo
    ue481CertSenasa: 8000,   // $/cab certificación UE 481
  },
  simulaciones: [],
  anoGanaderoActual: getAnoGanadero(),
  historialAnos: {},

  // ── Campo — costos de estructura y parámetros productivos ───────────────
  campo: {
    dolar:   1420,
    gasoil:  1100,
    hectareas: 0,
    sanidadPorCabAnio: 40000,  // $/cabeza/año — vacuna + desparasitación + minerales
    gdpTernero: 1.0,
    gdpNovilloInv: 0.5,
    gdpNovilloFaena: 1.1,
    gdpVaquillonaDesc: 0.5,
    // Impuestos
    pctIIBB: 3.0,           // % sobre ventas (ingresos brutos provincial)
    pctGanancias: 35,       // % sobre utilidad neta (estimado)
    inmobiliarioAnual: 0,   // $/año impuesto inmobiliario rural
    tasasAnuales: 0,        // $/año tasas viales, sanitarias, etc.
    // Amortizaciones
    amorMejoras: 0,         // $/año — alambrados, aguadas, corrales (vida útil 20 años)
    amorHaciendaReproductora: 0, // $/año — toros (vida útil 5 años)
    amorMaquinaria: 0,      // $/año — tractores, implementos (vida útil 10 años)
    empleados: [],
    maquinaria: { tractores: 0, mantenimientoMes: 0 },
    rolado: { hectareas: 0, litrosGasoilHa: 80, siembraHa: 0, costoSiembraHa: 25000 },
    viajes: { viajesAlMes: 0, kmPorViaje: 0, litrosCada100: 12 },
  },
  campoPastaje: {
    tropas:   [],
    periodos: [],
    terceros: [],
    precios:  { vacas: 6, vaquillonas: 5.5, toros: 5.5, terneras: 5.5, recria: 5.5 },
  },
  movimientos: [], // registro de compras y ventas del año ganadero
  __userEmail: "",         // email del usuario logueado para auto-guardado

  // ── Setters ────────────────────────────────────────────────────────────────
  setGlobal:          (p) => set(s => ({ global:          { ...s.global,          ...(typeof p === "function" ? p(s.global)          : p) } })),
  setGastos:          (p) => set(s => ({ gastos:          { ...s.gastos,          ...(typeof p === "function" ? p(s.gastos)          : p) } })),
  setCampoCria:       (p) => set(s => ({ campoCria:       { ...s.campoCria,       ...(typeof p === "function" ? p(s.campoCria)       : p) } })),
  setCampoRecria:     (p) => set(s => ({ campoRecria:     { ...s.campoRecria,     ...(typeof p === "function" ? p(s.campoRecria)     : p) } })),
  setCampoTerminacion:(p) => set(s => ({ campoTerminacion:{ ...s.campoTerminacion,...(typeof p === "function" ? p(s.campoTerminacion) : p) } })),
  setCampoPastaje:    (p) => set(s => ({ campoPastaje:    { ...s.campoPastaje,    ...(typeof p === "function" ? p(s.campoPastaje)    : p) } })),
  setCampo:           (p) => set(s => ({ campo:           { ...s.campo,           ...(typeof p === "function" ? p(s.campo)           : p) } })),
  setMovimientos:     (fn) => set(s => ({ movimientos: typeof fn === "function" ? fn(s.movimientos) : fn })),

  // ── Agregar al campo desde simulador ─────────────────────────────────────
  agregarAlCampo: ({ categoria, cantidad }) => set(s => {
    switch (categoria) {
      case "terneros-compra-machos":  return { campoRecria:     { ...s.campoRecria,     ternerosCompraMachos:  s.campoRecria.ternerosCompraMachos  + cantidad } };
      case "terneros-compra-hembras": return { campoRecria:     { ...s.campoRecria,     ternerosCompraHembras: s.campoRecria.ternerosCompraHembras + cantidad } };
      case "vacas":                   return { campoCria:        { ...s.campoCria,        vacas:          s.campoCria.vacas          + cantidad } };
      case "vaquillonas1":            return { campoCria: { ...s.campoCria, vaquillonas1: (s.campoCria.vaquillonas1??s.campoCria.vaquillonas??0) + cantidad } };
      case "vaquillonas2":            return { campoCria: { ...s.campoCria, vaquillonas2: (s.campoCria.vaquillonas2??0) + cantidad } };
      case "novillos-campo":          return { campoTerminacion: { ...s.campoTerminacion, novillosCampo:  s.campoTerminacion.novillosCampo  + cantidad } };
      case "novillos-feedlot":        return { campoTerminacion: { ...s.campoTerminacion, novillosFeedlot:s.campoTerminacion.novillosFeedlot + cantidad } };
      default: return {};
    }
  }),

  // ── Simulaciones ─────────────────────────────────────────────────────────
  agregarSimulacion: (sim) => set(s => ({ simulaciones: [{ ...sim, id: Date.now() }, ...s.simulaciones] })),
  borrarSimulacion:  (id)  => set(s => ({ simulaciones: s.simulaciones.filter(x => x.id !== id) })),
  borrarTodas:       ()    => set({ simulaciones: [] }),

  // ════════════════════════════════════════════════════════════════════════════
  // PILAR 2 — Cerrar año con dinámica biológica real
  // ════════════════════════════════════════════════════════════════════════════
  cerrarAnoGanadero: (datosVivo = null) => {
    const { campoCria: c, campoRecria: r, campoTerminacion: t, anoGanaderoActual, historialAnos, global: gl, campo: cp } = get();
    const mortCria   = c.pctMortandadCria   / 100;
    const mortRecria = r.pctMortandadRecria  / 100;
    const pctRepos   = c.pctReposicion      / 100;
    const pctMachos  = c.pctMachos          / 100;

    const preniadas    = Math.round((c.vacas + (c.vaquillonas1??c.vaquillonas??0) + (c.vaquillonas2??0)) * c.pctPreniez / 100);
    const nacidos      = Math.round(preniadas * (1 - mortCria));
    const totalDest    = c.ternerosNoDestetados > 0 ? c.ternerosNoDestetados : Math.round(nacidos * c.pctDestete / 100);
    const hembrasDest  = Math.round(totalDest * (1 - pctMachos));
    const hembrasRepos = Math.round(hembrasDest * pctRepos);

    const vacasMort   = Math.round(c.vacas * mortCria);
    const nuevasVacas = Math.max(0, c.vacas - c.vacias - vacasMort + (c.vaquillonas1??c.vaquillonas??0) + (c.vaquillonas2??0));
    const nuevasVaq   = hembrasRepos;
    const machosSobrev = Math.round((r.ternerosLiquidaMachos + r.ternerosCompraMachos) * (1 - mortRecria));

    // Balance economico del ano
    const precioNov = gl.precioNovilloInmag || 1800;
    const totalStock = c.vacas + (c.vaquillonas1??c.vaquillonas??0) + (c.vaquillonas2??0) + c.ternerosNoDestetados + c.toros + (c.vacias||0) + (c.vacaCut??0) + (c.vaqRechazo??0)
      + r.ternerosLiquidaMachos + r.ternerosLiquidaHembras + r.ternerosCompraMachos + r.ternerosCompraHembras + r.novillos
      + t.novillosCampo + t.novillosFeedlot;
    const hectareas = (cp&&cp.hectareas) || 1000;
    const evTotal = c.vacas*1.0 + ((c.vaquillonas1??c.vaquillonas??0)+(c.vaquillonas2??0))*0.85 + c.toros*1.3 + c.ternerosNoDestetados*0.55
      + (c.vacias||0)*1.0 + r.ternerosLiquidaMachos*0.7 + r.ternerosLiquidaHembras*0.7
      + r.ternerosCompraMachos*0.7 + r.ternerosCompraHembras*0.7 + r.novillos*0.95 + t.novillosCampo*1.0;

    const kgDestetados = totalDest * 165;
    const kgRecria = (r.ternerosLiquidaMachos + r.ternerosCompraMachos + r.novillos) * 320;
    const kgTerm = (t.novillosCampo + t.novillosFeedlot) * (t.pesoPromedioKg || 420);
    const kgVacasDescarte = Math.round((c.vacias||0) * 0.65 * 420);
    const kgTotalAnio = kgDestetados + kgRecria + kgTerm + kgVacasDescarte;
    const kgHaAnio = hectareas > 0 ? Math.round(kgTotalAnio / hectareas) : 0;

    const empleados = (cp&&cp.empleados) || [];
    const sanidadMesSnap = totalStock * ((cp&&cp.sanidadPorCabAnio)||40000) / 12;
    const empCosto = empleados.reduce((s,e) => {
      const bruto = e.sueldo * e.cantidad;
      return s + bruto + bruto*(e.cargasSociales/100) + (e.aguinaldo?bruto/12:0) + e.premio*e.cantidad;
    }, 0);
    const maqCosto = ((cp&&cp.maquinaria&&cp.maquinaria.tractores)||3) * ((cp&&cp.maquinaria&&cp.maquinaria.mantenimientoMes)||120000);
    const costoEst = (empCosto + maqCosto + sanidadMesSnap) * 12;

    const ingresoAnio = kgTotalAnio * precioNov;
    const margenAnio  = ingresoAnio - costoEst;
    const costoOpAnio = totalStock * ((gl.valorCabPromedio)||1500000) * ((gl.tasaOportunidadUSD||5)/100);
    const rendimientoReal = margenAnio - costoOpAnio;

    // Fix 4: si viene el dato del vivo (mismo cálculo que la app), usarlo → histórico comparable
    const S_totalStock = datosVivo?.totalStock  ?? totalStock;
    const S_kgTotal    = datosVivo?.kgTotalAnio ?? kgTotalAnio;
    const S_kgHa       = datosVivo?.kgHaAnio     ?? kgHaAnio;
    const S_evTotal    = datosVivo?.evTotal      ?? evTotal;
    const S_ingreso    = datosVivo?.ingresoAnio  ?? ingresoAnio;
    const S_margen     = S_ingreso - costoEst;
    const S_costoOp    = S_totalStock * ((gl.valorCabPromedio)||1500000) * ((gl.tasaOportunidadUSD||5)/100);
    const S_rendReal   = S_margen - S_costoOp;
    const snapshot = {
      ano: anoGanaderoActual,
      cria: { ...c }, recria: { ...r }, terminacion: { ...t },
      fechaCierre: new Date().toLocaleDateString("es-AR"),
      nota: (datosVivo && datosVivo.nota) || "",
      resumen: { totalDest, hembrasDest, hembrasRepos, vacasDescarte: c.vacias||0, machosSobrev },
      balance: {
        kgTotalAnio: S_kgTotal, kgHaAnio: S_kgHa, ingresoAnio: S_ingreso, costoEst, margenAnio: S_margen,
        costoOpAnio: S_costoOp, rendimientoReal: S_rendReal,
        evPorHa: Math.round((S_evTotal / hectareas) * 100) / 100,
        pctDestete: Math.round(totalDest / ((c.vacas + (c.vaquillonas1??c.vaquillonas??0) + (c.vaquillonas2??0)) || 1) * 100),
        totalStock: S_totalStock, hectareas,
      },
    };
    const [anioIn] = anoGanaderoActual.split("/").map(Number);

    set({
      campoCria:        { ...c },
      campoRecria:      { ...r },
      campoTerminacion: { ...t },
      anoGanaderoActual: `${anioIn+1}/${anioIn+2}`,
      historialAnos: { ...historialAnos, [anoGanaderoActual]: snapshot },
    });
    return snapshot;
  },
  reabrirUltimoAno: () => {
    const { historialAnos } = get();
    const keys = Object.keys(historialAnos || {}).sort();
    if (keys.length === 0) return null;
    const ano  = keys[keys.length - 1];
    const snap = historialAnos[ano];
    if (!snap) return null;
    const rest = { ...historialAnos };
    delete rest[ano];
    set({
      campoCria:        { ...snap.cria },
      campoRecria:      { ...snap.recria },
      campoTerminacion: { ...snap.terminacion },
      anoGanaderoActual: ano,
      historialAnos: rest,
    });
    return ano;
  },
}));

// Hooks selectivos para cada componente (evitan re-renders innecesarios)
function useGlobal()       { return useStore(vacaStore, function(s) { return s.global; }); }
function useGastos()       { return useStore(vacaStore, function(s) { return s.gastos; }); }
function useCampoCria()    { return useStore(vacaStore, function(s) { return s.campoCria; }); }
function useCampoRecria()  { return useStore(vacaStore, function(s) { return s.campoRecria; }); }
function useCampoTerm()    { return useStore(vacaStore, function(s) { return s.campoTerminacion; }); }
function useSimulaciones() { return useStore(vacaStore, function(s) { return s.simulaciones; }); }

// ─── Helpers ─────────────────────────────────────────────────────────────────
function fmt(n, dec = 0) {
  if (isNaN(n) || !isFinite(n)) return "—";
  return new Intl.NumberFormat("es-AR", {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  }).format(n);
}

function fmtMoney(n, dec = 0) {
  return (isNaN(n) || !isFinite(n)) ? "—" : "$ " + fmt(n, dec);
}

function fmtKg(n, dec = 1) {
  return (isNaN(n) || !isFinite(n)) ? "—" : fmt(n, dec) + " kg";
}

function fmtPct(n, dec = 1) {
  return (isNaN(n) || !isFinite(n)) ? "—" : (n > 0 ? "+" : "") + fmt(n, dec) + "%";
}

// ─── Global CSS (slider thumb enlarge + pastel bg) ───────────────────────────
// ─── Respaldo de datos: descargar / restaurar todo el campo ──────────────────
function descargarRespaldo() {
  const s = vacaStore.getState();
  const backup = {
    __soypekun_backup: true,
    version: 1,
    fecha: new Date().toISOString(),
    owner: s.__userEmail || null,
    datos: {
      global: s.global, gastos: s.gastos,
      campoCria: s.campoCria, campoRecria: s.campoRecria,
      campoTerminacion: s.campoTerminacion, campoPastaje: s.campoPastaje,
      campo: s.campo, movimientos: s.movimientos, simulaciones: s.simulaciones,
      anoGanaderoActual: s.anoGanaderoActual, historialAnos: s.historialAnos,
    },
  };
  try {
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `soypekun-respaldo-${hoyLocalISO()}.json`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch (e) { console.warn("descargarRespaldo:", e); return false; }
}

async function restaurarRespaldo(file) {
  const text = await file.text();
  const parsed = JSON.parse(text);
  const d = parsed && parsed.datos ? parsed.datos : parsed;
  if (!d || (!d.campoCria && !d.global)) throw new Error("El archivo no parece un respaldo de SoyPekun.");
  const campos = ["global", "gastos", "campoCria", "campoRecria", "campoTerminacion", "campoPastaje", "campo", "movimientos", "simulaciones", "anoGanaderoActual", "historialAnos"];
  const partial = {};
  campos.forEach(k => { if (d[k] !== undefined) partial[k] = d[k]; });
  vacaStore.setState(partial);
  const email = vacaStore.getState().__userEmail;
  if (email) { try { await guardarEstado(email); } catch (e) { console.warn("guardar tras restaurar:", e); } }
  return true;
}

const GLOBAL_STYLE = `
  @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Space+Grotesk:wght@500;600;700&display=swap');
  /* ── Background ──────────────────────────────────────────────────── */
  .app-bg { background: #ffffff; min-height: 100vh; }

  /* ── Login Screen ──────────────────────────────────────────────────── */
  @keyframes loginCardIn {
    from { opacity:0; transform: translateY(40px) scale(0.96); }
    to   { opacity:1; transform: translateY(0) scale(1); }
  }
  @keyframes bgFloat1 {
    0%,100% { transform: translate(0,0) scale(1); }
    50%      { transform: translate(20px,-30px) scale(1.05); }
  }
  @keyframes bgFloat2 {
    0%,100% { transform: translate(0,0) scale(1); }
    50%      { transform: translate(-15px,20px) scale(1.08); }
  }
  @keyframes bgFloat3 {
    0%,100% { transform: translate(0,0); }
    50%      { transform: translate(10px,15px); }
  }
  @keyframes loginFadeUp {
    from { opacity:0; transform: translateY(16px); }
    to   { opacity:1; transform: translateY(0); }
  }
  @keyframes spinDot {
    to { transform: rotate(360deg); }
  }
  .login-bg {
    min-height: 100vh;
    background: #163d44;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem 1rem;
    position: relative;
    overflow: hidden;
  }
  /* ════════════════════════════════════════════════════════════════ */
  /*  TAMAÑO DE TEXTO MOBILE — EDITAR ACÁ (este bloque es el que manda) */
  /*  index_2.css NO tiene efecto: estos !important lo pisan siempre.   */
  /*  Subí/bajá los px de abajo para agrandar o achicar.                */
  /* ════════════════════════════════════════════════════════════════ */
  @media (max-width: 640px) {
    html { font-size: 28px !important; }
    body { font-size: 28px !important; }

    /* Forzar tamaño mínimo en TODO elemento de texto */
    div, p, span, td, th, li, a, label, button, input, select, textarea, h1, h2, h3, h4, h5, h6 {
      font-size: 26px;
    }

    /* Clases de Tailwind explícitas (mayor prioridad) */
    .text-xs   { font-size: 24px !important; line-height: 1.5 !important; }
    .text-sm   { font-size: 27px !important; line-height: 1.5 !important; }
    .text-base { font-size: 30px !important; }
    .text-lg   { font-size: 35px !important; }
    .text-xl   { font-size: 40px !important; }
    .text-2xl  { font-size: 48px !important; }
    .text-3xl  { font-size: 56px !important; }
    .text-4xl  { font-size: 64px !important; }
    .text-\[10px\], .text-\[11px\], .text-\[12px\] { font-size: 23px !important; }

    /* Números mono siempre grandes */
    .font-mono { font-size: 30px !important; }
    .font-mono.text-2xl, .font-mono.text-3xl, .font-mono.text-4xl { font-size: 54px !important; }
    .font-mono.text-xl { font-size: 42px !important; }

    /* Uppercase labels */
    .uppercase.tracking-widest { font-size: 22px !important; letter-spacing: 0.03em !important; }
    .uppercase.tracking-wider  { font-size: 23px !important; }

    /* Inputs y selects */
    input, select, textarea { font-size: 28px !important; }

    /* Botones más fáciles de tocar */
    button { min-height: 60px !important; }

    /* Cards con más padding */
    .rounded-2xl { padding: 16px !important; }
    .rounded-3xl { padding: 18px !important; }
  }

  /* ════════════════════════════════════════════════════════════════════ */
  /*  MOBILE ROBUSTO — se aplica por clase .is-mobile (dispositivo táctil), */
  /*  NO por ancho de pantalla. Así funciona aunque el navegador del cel    */
  /*  esté en "modo escritorio" o reporte un ancho raro.                    */
  /*  La especificidad (html.is-mobile .clase) le gana a Tailwind.          */
  /*  Para agrandar/achicar TODO: cambiá los px de acá.                     */
  /* ════════════════════════════════════════════════════════════════════ */
  html.is-mobile { font-size: 30px !important; }
  html.is-mobile body { font-size: 30px !important; }

  html.is-mobile div, html.is-mobile p, html.is-mobile span,
  html.is-mobile td, html.is-mobile th, html.is-mobile li,
  html.is-mobile a, html.is-mobile label,
  html.is-mobile h1, html.is-mobile h2, html.is-mobile h3,
  html.is-mobile h4, html.is-mobile h5, html.is-mobile h6 { font-size: 28px; }

  html.is-mobile .text-xs   { font-size: 25px !important; line-height: 1.5 !important; }
  html.is-mobile .text-sm   { font-size: 28px !important; line-height: 1.5 !important; }
  html.is-mobile .text-base { font-size: 31px !important; }
  html.is-mobile .text-lg   { font-size: 36px !important; }
  html.is-mobile .text-xl   { font-size: 42px !important; }
  html.is-mobile .text-2xl  { font-size: 50px !important; }
  html.is-mobile .text-3xl  { font-size: 58px !important; }
  html.is-mobile .text-4xl  { font-size: 66px !important; }
  html.is-mobile .text-\\[10px\\], html.is-mobile .text-\\[11px\\],
  html.is-mobile .text-\\[12px\\] { font-size: 24px !important; }

  html.is-mobile .font-mono { font-size: 31px !important; }
  html.is-mobile .font-mono.text-2xl, html.is-mobile .font-mono.text-3xl,
  html.is-mobile .font-mono.text-4xl { font-size: 56px !important; }
  html.is-mobile .font-mono.text-xl { font-size: 44px !important; }

  html.is-mobile .uppercase.tracking-widest { font-size: 23px !important; letter-spacing: 0.03em !important; }
  html.is-mobile .uppercase.tracking-wider  { font-size: 24px !important; }

  /* Inputs y selects más grandes y cómodos */
  html.is-mobile input, html.is-mobile select, html.is-mobile textarea {
    font-size: 30px !important;
    min-height: 70px !important;
    padding: 12px 16px !important;
  }

  /* Botones grandes y fáciles de tocar */
  html.is-mobile button {
    font-size: 30px !important;
    min-height: 72px !important;
    padding: 14px 20px !important;
  }
  /* Botones chicos de +/- (steppers): cuadrados y grandes */
  html.is-mobile button.w-9, html.is-mobile button.w-10,
  html.is-mobile button.w-11, html.is-mobile button.w-12 {
    min-width: 72px !important;
    min-height: 72px !important;
  }

  /* Más aire en las tarjetas */
  html.is-mobile .rounded-2xl { padding: 18px !important; }
  html.is-mobile .rounded-3xl { padding: 20px !important; }

  @keyframes floatDollar1{0%,100%{transform:translateY(0) rotate(-15deg)}50%{transform:translateY(-40px) rotate(-8deg)}}
  @keyframes floatDollar2{0%,100%{transform:translateY(0) rotate(20deg)}50%{transform:translateY(-55px) rotate(28deg)}}
  @keyframes floatDollar3{0%,100%{transform:translateY(0) rotate(-5deg)}50%{transform:translateY(-30px) rotate(5deg)}}
  @keyframes floatDollar4{0%,100%{transform:translateY(0) rotate(35deg)}50%{transform:translateY(-48px) rotate(25deg)}}
  @keyframes floatDollar5{0%,100%{transform:translateY(0) rotate(-25deg)}50%{transform:translateY(-36px) rotate(-18deg)}}
  @keyframes floatDollar6{0%,100%{transform:translateY(0) rotate(10deg)}50%{transform:translateY(-60px) rotate(18deg)}}
  .login-dollar {
    position: absolute;
    color: #a7f3d0;
    font-weight: 900;
    pointer-events: none;
    user-select: none;
    line-height: 1;
  }
  .ld1{font-size:72px;opacity:.09;top:8%;left:4%;animation:floatDollar1 7s ease-in-out infinite;}
  .ld2{font-size:48px;opacity:.07;top:15%;right:6%;animation:floatDollar2 9s ease-in-out 1s infinite;}
  .ld3{font-size:96px;opacity:.06;bottom:12%;left:2%;animation:floatDollar3 8s ease-in-out 2s infinite;}
  .ld4{font-size:36px;opacity:.09;bottom:25%;right:4%;animation:floatDollar4 6s ease-in-out .5s infinite;}
  .ld5{font-size:60px;opacity:.07;top:55%;right:12%;animation:floatDollar5 10s ease-in-out 1.5s infinite;}
  .ld6{font-size:44px;opacity:.08;top:42%;left:15%;animation:floatDollar6 7.5s ease-in-out 3s infinite;}
  .login-blob {
    position: absolute;
    border-radius: 50%;
    opacity: 0.13;
    pointer-events: none;
  }
  .login-blob-1 { width:520px; height:520px; background:#0f2e33; top:-180px; right:-140px; animation: bgFloat1 8s ease-in-out infinite; }
  .login-blob-2 { width:340px; height:340px; background:#1e5560; bottom:-100px; left:-80px;  animation: bgFloat2 10s ease-in-out infinite; }
  .login-blob-3 { width:180px; height:180px; background:#256b73; top:40%; left:8%;          animation: bgFloat3 6s ease-in-out infinite; }
  .login-blob-4 { width:100px; height:100px; background:#2d7c85; bottom:20%; right:10%;      animation: bgFloat1 7s ease-in-out 2s infinite; }
  .login-card {
    background: #ffffff;
    border-radius: 28px;
    padding: 2.75rem 2.25rem 2rem;
    width: 100%;
    max-width: 420px;
    position: relative;
    z-index: 2;
    animation: loginCardIn 0.9s cubic-bezier(0.16,1,0.3,1) both;
    box-shadow: 0 32px 80px -8px rgba(6,78,59,0.45);
  }
  .login-logo-wrap {
    display: flex;
    flex-direction: column;
    align-items: center;
    margin-bottom: 1.25rem;
    animation: loginLogoIn 0.6s cubic-bezier(0.34,1.56,0.64,1) 0.1s both;
  }
  @keyframes loginLogoIn {
    from { opacity:0; transform: scale(0.6) rotate(-6deg); }
    to   { opacity:1; transform: scale(1) rotate(0deg); }
  }
  .login-line {
    height: 2px;
    width: 56px;
    background: linear-gradient(90deg, #10b981, #34d399, transparent);
    border-radius: 2px;
    margin-bottom: 8px;
    animation: loginLineGrow 0.5s cubic-bezier(0.34,1.56,0.64,1) 0.5s both;
  }
  @keyframes loginLineGrow {
    from { width: 0; opacity: 0; }
    to   { width: 56px; opacity: 1; }
  }
  .login-slogan-badge {
    background: linear-gradient(135deg, #163d44, #1e5560);
    color: #a7f3d0;
    font-size: 9px;
    font-weight: 800;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    padding: 3px 9px;
    border-radius: 20px;
  }
  .login-slogan {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.18em;
    color: #6b7280;
    text-transform: uppercase;
    margin: 0;
  }
  .login-heading {
    font-size: 22px;
    font-weight: 900;
    color: #111827;
    margin: 0 0 0.3rem;
    text-align: center;
    letter-spacing: -0.5px;
    animation: loginFadeUp 0.5s 0.18s both;
  }
  .login-sub {
    font-size: 13px;
    color: #6b7280;
    text-align: center;
    margin: 0 0 1.5rem;
    line-height: 1.55;
    animation: loginFadeUp 0.5s 0.24s both;
  }
  .login-input-wrap {
    position: relative;
    margin-bottom: 0.75rem;
    animation: loginFadeUp 0.5s 0.3s both;
  }
  .login-input-icon {
    position: absolute;
    left: 14px;
    top: 50%;
    transform: translateY(-50%);
    opacity: 0.35;
    pointer-events: none;
  }
  .login-input {
    width: 100%;
    box-sizing: border-box;
    padding: 14px 14px 14px 44px;
    font-size: 16px;
    border: 2px solid #e5e7eb;
    border-radius: 14px;
    outline: none;
    font-family: inherit;
    color: #111827;
    background: #f9fafb;
    transition: border-color 0.2s, box-shadow 0.2s, background 0.2s;
  }
  .login-input:focus {
    border-color: #10b981;
    background: #fff;
    box-shadow: 0 0 0 4px rgba(16,185,129,0.14);
  }
  .login-input::placeholder { color: #9ca3af; }
  .login-input.error {
    border-color: #ef4444;
    box-shadow: 0 0 0 4px rgba(239,68,68,0.12);
  }
  .login-btn {
    width: 100%;
    padding: 14px;
    background: linear-gradient(135deg, #163d44 0%, #1e5560 100%);
    color: #fff;
    border: none;
    border-radius: 14px;
    font-size: 15px;
    font-weight: 800;
    cursor: pointer;
    letter-spacing: 0.02em;
    transition: transform 0.2s cubic-bezier(0.34,1.56,0.64,1), box-shadow 0.2s, opacity 0.2s;
    animation: loginFadeUp 0.5s 0.36s both;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
  }
  .login-btn:hover:not(:disabled) {
    transform: translateY(-2px);
    box-shadow: 0 10px 28px rgba(6,78,59,0.4);
  }
  .login-btn:active:not(:disabled) { transform: scale(0.97); }
  .login-btn:disabled { opacity: 0.7; cursor: not-allowed; }
  .login-feats {
    display: flex;
    justify-content: center;
    gap: 24px;
    margin-top: 1.5rem;
    animation: loginFadeUp 0.5s 0.44s both;
  }
  .login-feat {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 5px;
  }
  .login-feat-icon {
    width: 38px; height: 38px;
    border-radius: 11px;
    display: flex; align-items: center; justify-content: center;
  }
  .login-feat-label {
    font-size: 10px;
    font-weight: 700;
    color: #9ca3af;
    text-align: center;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    line-height: 1.3;
  }
  .login-toast {
    margin-top: 0.75rem;
    background: #ecfdf5;
    border: 2px solid #6ee7b7;
    border-radius: 14px;
    padding: 13px 15px;
    display: flex;
    align-items: flex-start;
    gap: 11px;
    animation: loginFadeUp 0.4s both;
  }
  .login-toast-dot {
    width: 10px; height: 10px;
    background: #10b981;
    border-radius: 50%;
    margin-top: 3px;
    flex-shrink: 0;
    animation: pulse-glow 1.5s ease-in-out infinite;
  }
  .login-error-msg {
    margin-top: 0.6rem;
    background: #fef2f2;
    border: 1.5px solid #fca5a5;
    border-radius: 12px;
    padding: 10px 13px;
    font-size: 13px;
    color: #dc2626;
    font-weight: 600;
    animation: loginFadeUp 0.3s both;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .login-note {
    font-size: 11px;
    color: #9ca3af;
    text-align: center;
    margin-top: 1.25rem;
    line-height: 1.55;
    animation: loginFadeUp 0.5s 0.5s both;
  }
  .login-spinner {
    width: 18px; height: 18px;
    border: 2.5px solid rgba(255,255,255,0.4);
    border-top-color: #fff;
    border-radius: 50%;
    animation: spinDot 0.7s linear infinite;
  }

  /* ── Google Fonts ──────────────────────────────────────────────────── */
  @import url('https://fonts.googleapis.com/css2?family=Syne:wght@700;800;900&display=swap');

  /* ── Mobile-first touch sizing ───────────────────────────────────── */
  @media (max-width: 640px) {
    input[type=number] { font-size: 20px !important; }
  }

  /* ── New animations ─────────────────────────────────────────────────── */
  @keyframes popIn {
    0%   { opacity: 0; transform: scale(0.8) translateY(10px); }
    70%  { transform: scale(1.04) translateY(-2px); }
    100% { opacity: 1; transform: scale(1) translateY(0); }
  }
  @keyframes slideRight {
    from { opacity: 0; transform: translateX(-16px); }
    to   { opacity: 1; transform: translateX(0); }
  }
  @keyframes gradientShift {
    0%   { background-position: 0% 50%; }
    50%  { background-position: 100% 50%; }
    100% { background-position: 0% 50%; }
  }
  @keyframes wiggle {
    0%,100% { transform: rotate(-3deg); }
    50%      { transform: rotate(3deg); }
  }
  @keyframes pulseScale {
    0%,100% { transform: scale(1); }
    50%      { transform: scale(1.06); }
  }
  @keyframes glow {
    0%,100% { box-shadow: 0 0 0 0 rgba(16,185,129,0); }
    50%      { box-shadow: 0 0 16px 4px rgba(16,185,129,0.3); }
  }
  @keyframes countUp {
    from { opacity: 0; transform: translateY(8px); }
    to   { opacity: 1; transform: translateY(0); }
  }

  /* ── Animated components ──────────────────────────────────────────── */
  .section-enter { animation: slideRight 0.4s cubic-bezier(0.16,1,0.3,1) both; }
  .kpi-pop       { animation: popIn 0.7s cubic-bezier(0.34,1.56,0.64,1) both; }
  .kpi-pop:nth-child(1) { animation-delay: 0.08s; }
  .kpi-pop:nth-child(2) { animation-delay: 0.18s; }
  .kpi-pop:nth-child(3) { animation-delay: 0.28s; }
  .kpi-pop:nth-child(4) { animation-delay: 0.38s; }
  .kpi-pop:nth-child(5) { animation-delay: 0.48s; }
  .kpi-pop:nth-child(6) { animation-delay: 0.58s; }
  .value-update  { animation: countUp 0.3s ease both; }

  /* ── Gradient text ────────────────────────────────────────────────── */
  .gradient-text {
    background: linear-gradient(135deg, #10b981, #0ea5e9, #8b5cf6);
    background-size: 200% 200%;
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    background-clip: text;
    animation: gradientShift 4s ease infinite;
  }

  /* ── Section title accent line ────────────────────────────────────── */
  .section-accent {
    background: linear-gradient(90deg, #10b981, #0ea5e9, transparent);
    height: 2px;
    border-radius: 2px;
  }

  /* ── Glowing positive values ──────────────────────────────────────── */
  .glow-green { animation: glow 2.5s ease-in-out infinite; border-radius: 12px; }

  /* ── Hover lift on cards ──────────────────────────────────────────── */
  .card-hover {
    transition: transform 0.2s cubic-bezier(0.34,1.56,0.64,1), box-shadow 0.2s ease;
  }
  .card-hover:hover { transform: translateY(-3px); box-shadow: 0 12px 32px -4px rgba(0,0,0,0.12); }

  /* ── Pulsing badge ────────────────────────────────────────────────── */
  .badge-pulse { animation: pulseScale 2s ease-in-out infinite; }

  /* ── Field focus ring glow ────────────────────────────────────────── */
  input[type=number]:focus { box-shadow: 0 0 0 3px rgba(16,185,129,0.25) !important; }

  /* ── Sliders ──────────────────────────────────────────────────────── */
  input[type=range] {
    -webkit-appearance: none;
    appearance: none;
    height: 6px;
    border-radius: 9999px;
    outline: none;
    cursor: pointer;
    transition: all 0.2s;
  }
  input[type=range]::-webkit-slider-runnable-track {
    height: 6px;
    border-radius: 9999px;
  }
  input[type=range]::-moz-range-track {
    height: 6px;
    border-radius: 9999px;
    background: #d1fae5;
  }
  input[type=range]::-moz-range-progress {
    height: 6px;
    border-radius: 9999px;
    background: #10b981;
  }
  input[type=range]::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: #10b981;
    cursor: pointer;
    border: 2px solid white;
    box-shadow: 0 1px 4px rgba(0,0,0,.2);
    transition: transform 0.18s cubic-bezier(.34,1.56,.64,1);
  }
  input[type=range]:hover::-webkit-slider-thumb { transform: scale(1.25); }
  input[type=range]:active::-webkit-slider-thumb,
  input[type=range]:focus::-webkit-slider-thumb { transform: scale(1.5); }
  input[type=range]::-moz-range-thumb {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: #10b981;
    cursor: pointer;
    border: 2px solid white;
    box-shadow: 0 1px 4px rgba(0,0,0,.2);
    transition: transform 0.18s cubic-bezier(.34,1.56,.64,1);
  }
  input[type=range]:hover::-moz-range-thumb { transform: scale(1.25); }
  input[type=range]:active::-moz-range-thumb { transform: scale(1.5); }

  /* ── Desktop layout improvements ─────────────────────────────────── */
  @media (min-width: 1024px) {
    .desktop-two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 1.5rem; }
  }

  /* Toast animation */
  @keyframes toastIn {
    from { opacity: 0; transform: translateY(20px) scale(0.95); }
    to   { opacity: 1; transform: translateY(0) scale(1); }
  }


  /* ── xs breakpoint ────────────────────────────────────────────────────── */
  @media (min-width: 480px) {
    .xs\:inline { display: inline !important; }
    .xs\:hidden  { display: none !important; }
  }
  @media (max-width: 479px) {
    .xs\:inline { display: none !important; }
    .xs\:hidden  { display: inline !important; }
  }

  /* ── Mobile optimizations ────────────────────────────────────────────── */
  @media (max-width: 640px) {
    input[type=number] { font-size: 20px !important; min-height: 52px; }
  }

  /* ── Extra vivid accents ─────────────────────────────────────────────── */
  @keyframes rainbowBorder {
    0%   { border-color: #10b981; }
    25%  { border-color: #0ea5e9; }
    50%  { border-color: #8b5cf6; }
    75%  { border-color: #f59e0b; }
    100% { border-color: #10b981; }
  }
  @keyframes slideUp {
    from { opacity: 0; transform: translateY(20px); }
    to   { opacity: 1; transform: translateY(0); }
  }
  @keyframes zoomIn {
    from { opacity: 0; transform: scale(0.9); }
    to   { opacity: 1; transform: scale(1); }
  }

  .result-positive {
    background: linear-gradient(135deg, #ecfdf5, #d1fae5);
    border-color: #10b981 !important;
    animation: glow 3s ease-in-out infinite;
  }
  .result-negative {
    background: linear-gradient(135deg, #fef2f2, #fee2e2);
    border-color: #ef4444 !important;
  }
  .nav-accent {
    background: linear-gradient(135deg, #1e293b, #334155);
  }
  .module-badge-poder     { background: linear-gradient(135deg, #0ea5e9, #06b6d4); }
  .module-badge-vientres  { background: linear-gradient(135deg, #8b5cf6, #7c3aed); }
  .module-badge-invernada { background: linear-gradient(135deg, #10b981, #0d9488); }

  /* ── Vibrant section backgrounds ────────────────────────────────────── */
  .section-teal    { background: linear-gradient(135deg, #f0fdfa, #ccfbf1); border-color: #5eead4; }
  .section-violet  { background: linear-gradient(135deg, #faf5ff, #ede9fe); border-color: #c4b5fd; }
  .section-amber   { background: linear-gradient(135deg, #fffbeb, #fef3c7); border-color: #fcd34d; }
  .section-lime    { background: linear-gradient(135deg, #f7fee7, #ecfccb); border-color: #bef264; }
  .section-sky     { background: linear-gradient(135deg, #f0f9ff, #e0f2fe); border-color: #7dd3fc; }

  /* ── Animated number display ─────────────────────────────────────────── */
  .num-positive { color: #059669; font-weight: 900; }
  .num-negative { color: #dc2626; font-weight: 900; }
  .num-neutral  { color: #1e293b; font-weight: 900; }

  /* Smooth horizontal scroll for tables on mobile */
  .table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
  .table-scroll::-webkit-scrollbar { height: 4px; }
  .table-scroll::-webkit-scrollbar-track { background: #f1f5f9; border-radius: 2px; }
  .table-scroll::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 2px; }

  /* ── Dashboard animations ───────────────────────────────────────────── */
  @keyframes fadeSlideUp {
    from { opacity: 0; transform: translateY(24px); }
    to   { opacity: 1; transform: translateY(0); }
  }
  @keyframes fadeIn {
    from { opacity: 0; }
    to   { opacity: 1; }
  }
  .dash-card {
    animation: fadeSlideUp 0.7s cubic-bezier(0.16, 1, 0.3, 1) both;
  }
  .dash-card:nth-child(1) { animation-delay: 0.08s; }
  .dash-card:nth-child(2) { animation-delay: 0.22s; }
  .dash-card:nth-child(3) { animation-delay: 0.36s; }
  .dash-welcome { animation: fadeSlideUp 0.4s cubic-bezier(0.16, 1, 0.3, 1) both; }
  .dash-stats   { animation: fadeSlideUp 0.4s cubic-bezier(0.16, 1, 0.3, 1) 0.35s both; }
  .simulator-enter { animation: fadeSlideUp 0.35s cubic-bezier(0.16, 1, 0.3, 1) both; }

  /* ── Simulator zoom-in from center ──────────────────────────────────────── */
  @keyframes zoomFromCenter {
    0%   { opacity: 0; transform: scale(0.3) translateY(20px); }
    60%  { opacity: 1; transform: scale(1.03) translateY(-3px); }
    100% { opacity: 1; transform: scale(1) translateY(0); }
  }
  @keyframes zoomFromCenterFast {
    0%   { opacity: 0; transform: scale(0.2); }
    55%  { transform: scale(1.04); }
    100% { opacity: 1; transform: scale(1); }
  }
  .sim-zoom-enter {
    animation: zoomFromCenter 0.65s cubic-bezier(0.34, 1.56, 0.64, 1) both;
    transform-origin: center center;
  }

  /* ── Dashboard card hover ───────────────────────────────────────────── */
  .dash-card-inner {
    transition: transform 0.22s cubic-bezier(0.34, 1.56, 0.64, 1), box-shadow 0.22s ease;
  }
  .dash-card-inner:hover {
    transform: translateY(-6px) scale(1.015);
    box-shadow: 0 20px 48px -8px rgba(0,0,0,0.18);
  }
  .dash-card-inner:active {
    transform: translateY(-2px) scale(1.005);
  }

  /* ── Card shimmer effect ─────────────────────────────────────────────── */
  @keyframes shimmer {
    0%   { background-position: -200% center; }
    100% { background-position: 200% center; }
  }
  @keyframes pulse-glow {
    0%, 100% { box-shadow: 0 0 0 0 rgba(255,255,255,0); }
    50%       { box-shadow: 0 0 20px 4px rgba(255,255,255,0.4); }
  }
  @keyframes float {
    0%, 100% { transform: translateY(0px) rotate(0deg); }
    33%       { transform: translateY(-6px) rotate(3deg); }
    66%       { transform: translateY(-3px) rotate(-2deg); }
  }
  @keyframes spin-slow {
    from { transform: rotate(0deg); }
    to   { transform: rotate(360deg); }
  }
  @keyframes bounce-icon {
    0%, 100% { transform: scale(1) translateY(0); }
    50%       { transform: scale(1.15) translateY(-4px); }
  }
  .card-icon-float { animation: float 3s ease-in-out infinite; }
  .card-icon-bounce { animation: bounce-icon 2s ease-in-out infinite; }
  .card-icon-spin   { animation: spin-slow 8s linear infinite; }

  /* ── Card gradient backgrounds ───────────────────────────────────────── */
  .card-green {
    background: linear-gradient(135deg, #163d44 0%, #1a4a52 40%, #1e5560 100%);
  }
  .card-multi {
    background: linear-gradient(135deg, #312e81 0%, #4c1d95 30%, #7c3aed 60%, #db2777 100%);
  }
  .card-amber {
    background: linear-gradient(135deg, #92400e 0%, #b45309 40%, #d97706 100%);
  }
  .card-strip-green  { background: linear-gradient(90deg, #10b981, #34d399, #6ee7b7); }
  .card-strip-multi  { background: linear-gradient(90deg, #6366f1, #a855f7, #ec4899); }
  .card-strip-amber  { background: linear-gradient(90deg, #f59e0b, #fb923c, #ef4444); }
  .card-campo        { background: linear-gradient(135deg, #1e3a5f 0%, #1e4d8c 50%, #1a6b5c 100%); }
  .card-strip-campo  { background: linear-gradient(90deg, #3b82f6, #0ea5e9, #10b981); }
  .card-simulador    { background: linear-gradient(135deg, #1a1a2e 0%, #16213e 50%, #0f3460 100%); }
  .card-strip-sim    { background: linear-gradient(90deg, #8b5cf6, #6366f1, #3b82f6); }

  /* ── Campo animations ─────────────────────────────────────────────── */
  @keyframes catPop {
    0%   { opacity:0; transform: scale(0.85) translateY(8px); }
    70%  { transform: scale(1.03); }
    100% { opacity:1; transform: scale(1) translateY(0); }
  }
  .cat-enter { animation: catPop 0.7s cubic-bezier(0.34,1.56,0.64,1) both; }
  .cat-enter:nth-child(1) { animation-delay: 0.05s; }
  .cat-enter:nth-child(2) { animation-delay: 0.12s; }
  .cat-enter:nth-child(3) { animation-delay: 0.19s; }

  /* ════════════════════════════════════════════════════════════════
     NEUMORFISMO — REDESIGN VISUAL EXCLUSIVO
     Solo se modifican: background, box-shadow, border-color, color.
     Layout intacto: ningún width, height, flex, grid ni media-query
     estructural fue alterado.
     ════════════════════════════════════════════════════════════════ */

  /* ── Variables del sistema ────────────────────────────────────── */
  :root {
    --nm-bg:   #F4F7F3;                            /* fondo de página (verde muy claro) */
    --nm-deep: #EAF0EA;                            /* tono levemente más oscuro */
    --nm-card: #ffffff;                            /* tarjetas: blanco limpio */
    --nm-line: #E6EBE5;                            /* bordes finos */
    --nm-sl:   rgba(255,255,255,0.9);
    --nm-sd:   rgba(22,48,73,0.06);
    --nm-text: #163049;                            /* texto navy */
    --nm-sub:  #5A6B6E;                            /* texto secundario */
    --nm-up:   0 6px 20px rgba(22,48,73,0.07);
    --nm-up-s: 0 3px 10px rgba(22,48,73,0.05);
    --nm-dn:   none;
    --nm-dn-s: none;
  }

  /* ── 1. Fondo global ──────────────────────────────────────────── */
  body, .app-bg {
    background: var(--nm-bg) !important;
    color: var(--nm-text) !important;
    font-family: 'Plus Jakarta Sans', ui-sans-serif, system-ui, -apple-system, sans-serif;
  }

  /* ── 2. Textos: contraste garantizado ────────────────────────── */
  .text-slate-800, .text-slate-700 { color: var(--nm-text) !important; }
  .text-slate-600, .text-slate-500 { color: var(--nm-sub)  !important; }
  .text-slate-400, .text-slate-300 { color: rgba(100,116,139,0.68) !important; }

  /* ── 3. Fondos neutros → blanco (tarjetas) / claro (paneles) ────── */
  .bg-white { background: var(--nm-card) !important; }
  .bg-slate-50, .bg-slate-100, .bg-gray-50 {
    background: #EEF3EE !important;
  }

  /* ── 4. Gradientes — sólo overrideamos los que son puramente neutros ────
     (from-slate-50 to-white) que quedan igual de grises que el fondo;
     los gradientes de color se conservan para diferenciar secciones. */
  .from-slate-50.to-white, .from-gray-50.to-white {
    background: var(--nm-bg) !important;
  }

  /* ── 5. Paneles tintados (bg-*-50/100) — conservan su tinte ────
     Dan identidad visual a cada sección (verde=ganadero, etc.)
     Neumorfismo: el volumen lo dan las sombras, el color las tints. */

  /* ── 6. Tarjetas: blanco limpio con borde fino y sombra suave ──── */
  .rounded-3xl, .rounded-2xl {
    background:   var(--nm-card) !important;
    box-shadow:   var(--nm-up) !important;
    border-color: var(--nm-line) !important;
  }
  .rounded-xl {
    background:   var(--nm-card)  !important;
    box-shadow:   var(--nm-up-s) !important;
    border-color: var(--nm-line)  !important;
  }

  /* ── 7. Sombras de Tailwind → neumórficas ────────────────────── */
  .shadow-xl, .shadow-lg, .shadow-md { box-shadow: var(--nm-up)   !important; }
  .shadow-sm, .shadow               { box-shadow: var(--nm-up-s) !important; }

  /* ── 8. Bordes: neutros → línea fina; los de color conservan su tinte ── */
  [class*="border-slate"], [class*="border-gray"] { border-color: var(--nm-line) !important; }

  /* ── 9. Restaurar MenuCards oscuras (identidad visual del menú) */
  .card-green     { background: linear-gradient(135deg,#163d44 0%,#1a4a52 40%,#1e5560 100%) !important; }
  .card-multi     { background: linear-gradient(135deg,#312e81 0%,#4c1d95 30%,#7c3aed 60%,#db2777 100%) !important; }
  .card-amber     { background: linear-gradient(135deg,#92400e 0%,#b45309 40%,#d97706 100%) !important; }
  .card-campo     { background: linear-gradient(135deg,#1e3a5f 0%,#1e4d8c 50%,#1a6b5c 100%) !important; }
  .card-simulador { background: linear-gradient(135deg,#1a1a2e 0%,#16213e 50%,#0f3460 100%) !important; }
  .card-green, .card-multi, .card-amber, .card-campo, .card-simulador {
    box-shadow: 8px 8px 20px rgba(0,0,0,0.55), -3px -3px 10px rgba(255,255,255,0.07) !important;
  }

  /* ── 10. Restaurar CTAs coloreados + sombra neumórfica de color */
  .bg-emerald-600 {
    background: #059669 !important;
    box-shadow: 5px 5px 13px rgba(4,120,87,0.50), -3px -3px 9px rgba(167,243,208,0.60) !important;
  }
  .bg-emerald-700 { background: #047857 !important; }
  .bg-emerald-500 { background: #10b981 !important; }
  .bg-lime-600 {
    background: #65a30d !important;
    box-shadow: 5px 5px 13px rgba(70,110,10,0.45), -3px -3px 9px rgba(217,249,157,0.60) !important;
  }
  .bg-violet-500 {
    background: #8b5cf6 !important;
    box-shadow: 5px 5px 13px rgba(100,50,200,0.45),-3px -3px 9px rgba(237,233,254,0.60) !important;
  }
  .bg-violet-600 {
    background: #7c3aed !important;
    box-shadow: 5px 5px 13px rgba(90,40,185,0.50), -3px -3px 9px rgba(237,233,254,0.55) !important;
  }
  .bg-teal-600 {
    background: #0d9488 !important;
    box-shadow: 5px 5px 13px rgba(10,120,110,0.50),-3px -3px 9px rgba(204,251,241,0.60) !important;
  }
  .bg-sky-500 {
    background: #0ea5e9 !important;
    box-shadow: 5px 5px 13px rgba(10,130,200,0.45),-3px -3px 9px rgba(224,242,254,0.60) !important;
  }
  .bg-sky-600   { background: #0284c7 !important; }
  .bg-blue-600  { background: #2563eb !important; }
  .bg-red-500, .bg-red-600 {
    background: #ef4444 !important;
    box-shadow: 5px 5px 13px rgba(180,30,30,0.50), -3px -3px 9px rgba(254,226,226,0.60) !important;
  }
  .bg-amber-600 {
    background: #d97706 !important;
    box-shadow: 5px 5px 13px rgba(170,90,10,0.50), -3px -3px 9px rgba(254,243,199,0.60) !important;
  }
  .bg-rose-500  { background: #f43f5e !important; }
  .bg-slate-700, .bg-slate-800 { background: #334155 !important; }

  /* ── 11. Login (pantalla de acceso — fondo oscuro intacto) ───── */
  .login-bg { background: #163d44 !important; box-shadow: none !important; }

  /* ── 12. Inputs: blancos con borde fino, foco verde ──────────── */
  input[type="text"],
  input[type="number"],
  input[type="email"],
  input[type="search"],
  select, textarea {
    background:   var(--nm-card)  !important;
    box-shadow:   none  !important;
    border: 1px solid var(--nm-line) !important;
    color:        var(--nm-text) !important;
  }
  input[type="text"]:focus,
  input[type="number"]:focus,
  select:focus, textarea:focus {
    box-shadow: 0 0 0 3px rgba(47,157,78,0.18) !important;
    border-color: #2F9D4E !important;
    outline: none !important;
  }

  /* ── 13. Botones: transición + sombra neumórfica de color ────── */
  button { transition: box-shadow 0.15s ease !important; }

  button[class*="bg-emerald"], button[class*="bg-green"] {
    box-shadow: 5px 5px 13px rgba(4,120,87,0.50), -3px -3px 9px rgba(167,243,208,0.60) !important;
  }
  button[class*="bg-emerald"]:active, button[class*="bg-green"]:active {
    box-shadow: inset 4px 4px 9px rgba(4,120,87,0.45),
                inset -3px -3px 7px rgba(167,243,208,0.50) !important;
  }
  button[class*="bg-lime"] {
    box-shadow: 5px 5px 13px rgba(70,110,10,0.45), -3px -3px 9px rgba(217,249,157,0.60) !important;
  }
  button[class*="bg-lime"]:active {
    box-shadow: inset 4px 4px 9px rgba(70,110,10,0.40),
                inset -3px -3px 7px rgba(217,249,157,0.50) !important;
  }
  button[class*="bg-violet"], button[class*="bg-purple"] {
    box-shadow: 5px 5px 13px rgba(100,50,200,0.45), -3px -3px 9px rgba(237,233,254,0.60) !important;
  }
  button[class*="bg-violet"]:active, button[class*="bg-purple"]:active {
    box-shadow: inset 4px 4px 9px rgba(100,50,200,0.40),
                inset -3px -3px 7px rgba(237,233,254,0.50) !important;
  }
  button[class*="bg-sky"], button[class*="bg-blue"], button[class*="bg-cyan"] {
    box-shadow: 5px 5px 13px rgba(10,100,180,0.45), -3px -3px 9px rgba(224,242,254,0.60) !important;
  }
  button[class*="bg-teal"] {
    box-shadow: 5px 5px 13px rgba(10,120,110,0.50), -3px -3px 9px rgba(204,251,241,0.60) !important;
  }
  button[class*="bg-amber"] {
    box-shadow: 5px 5px 13px rgba(170,90,10,0.50), -3px -3px 9px rgba(254,243,199,0.60) !important;
  }
  button[class*="bg-red"], button[class*="bg-rose"] {
    box-shadow: 5px 5px 13px rgba(180,30,30,0.50), -3px -3px 9px rgba(254,226,226,0.60) !important;
  }

  /* ── 14. Slider: track hundido + thumb extruido ──────────────── */
  input[type=range] { background: transparent !important; box-shadow: none !important; }
  input[type=range]::-webkit-slider-runnable-track {
    background:    var(--nm-deep) !important;
    box-shadow:    inset 2px 2px 5px var(--nm-sd), inset -2px -2px 5px var(--nm-sl) !important;
    border-radius: 8px !important;
    height:        6px !important;
  }
  input[type=range]::-moz-range-track {
    background:    var(--nm-deep) !important;
    box-shadow:    inset 2px 2px 5px var(--nm-sd), inset -2px -2px 5px var(--nm-sl) !important;
    border-radius: 8px !important;
    height:        6px !important;
  }
  input[type=range]::-webkit-slider-thumb {
    background: var(--nm-bg) !important;
    box-shadow: 3px 3px 7px var(--nm-sd), -2px -2px 5px var(--nm-sl) !important;
    border:     2px solid rgba(163,177,198,0.20) !important;
  }
  input[type=range]::-moz-range-thumb {
    background: var(--nm-bg) !important;
    box-shadow: 3px 3px 7px var(--nm-sd), -2px -2px 5px var(--nm-sl) !important;
    border:     2px solid rgba(163,177,198,0.20) !important;
  }

  /* ── 15. Header sticky: blanco sobre fondo gris neumórfico ────
     El nav blanco diferencia el header del cuerpo gris (nm-base).
     La sombra inferior marca el límite sin necesitar border-color. */
  .sticky.top-0 {
    background:   #fff       !important;
    box-shadow:   0 1px 0 var(--nm-line), 0 4px 16px rgba(22,48,73,0.04) !important;
    border-color: var(--nm-line) !important;
  }

  /* ── 16. Tablas ──────────────────────────────────────────────── */
  table { background: transparent !important; }
  tr    { border-color: rgba(163,177,198,0.20) !important; }

  /* ── 17. Scrollbar ───────────────────────────────────────────── */
  ::-webkit-scrollbar       { width:6px; height:6px; }
  ::-webkit-scrollbar-track {
    background: var(--nm-bg) !important;
    box-shadow: inset 2px 2px 5px var(--nm-sd) !important;
    border-radius: 10px;
  }
  ::-webkit-scrollbar-thumb {
    background:  var(--nm-deep) !important;
    box-shadow:  2px 2px 4px var(--nm-sd), -1px -1px 3px var(--nm-sl) !important;
    border-radius: 10px;
  }

  /* ── Logo ──────────────────────────────────────────────────────────────────
     • Dashboard/home (fondo gris): placa blanca neumórfica — el blanco del
       JPEG queda como elemento de diseño intencional, elevado con sombra.
     • Nav/header (fondo blanco): sin placa — el blanco del JPEG se funde
       con el header blanco → no se ve ningún rectángulo, logo flotante limpio.
     • Login (fondo verde oscuro): intacto, fue diseñado para ese fondo.    */
  img[alt="SoyPekun"] {
    background:    white !important;
    border-radius: 18px  !important;
    box-shadow:    var(--nm-up) !important;
  }
  /* Header blanco: el JPEG blanco se funde — sin placa ni sombra visible */
  nav img[alt="SoyPekun"] {
    background:    transparent !important;
    border-radius: 10px        !important;
    box-shadow:    none        !important;
  }
  /* Login: fondo oscuro, intacto */
  .login-bg img[alt="SoyPekun"] {
    background:    transparent !important;
    border-radius: 0           !important;
    box-shadow:    none        !important;
  }

`;

// ─── Long-press hook ──────────────────────────────────────────────────────────
function useLongPress(callback, delay = 120) {
  const intervalRef  = useRef(null);
  const timeoutRef   = useRef(null);
  const callbackRef  = useRef(callback);
  const isActiveRef  = useRef(false);

  // Mantener siempre la referencia al callback actualizado
  useEffect(() => { callbackRef.current = callback; }, [callback]);

  // Cleanup garantizado al desmontar el componente
  useEffect(() => () => { stop(); }, []);

  function stop() {
    isActiveRef.current = false;
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }

  function start(e) {
    // Prevenir doble disparo por superposición de eventos touch/mouse
    if (e && e.type === 'mousedown' && e.sourceCapabilities?.firesTouchEvents) return;

    // Siempre limpiar cualquier intervalo/timeout previo antes de iniciar
    stop();

    isActiveRef.current = true;
    callbackRef.current(); // disparo inmediato al presionar

    timeoutRef.current = setTimeout(() => {
      if (!isActiveRef.current) return;
      intervalRef.current = setInterval(() => {
        if (!isActiveRef.current) {
          stop();
          return;
        }
        callbackRef.current();
      }, delay);
    }, 400);
  }

  return {
    onMouseDown:  start,
    onMouseUp:    stop,
    onMouseLeave: stop,
    onTouchStart: (e) => { e.preventDefault(); start(e); },
    onTouchEnd:   stop,
    onTouchCancel: stop,
  };
}

// ─── Slider config per field type ────────────────────────────────────────────
function getSliderConfig(unit, step, value) {
  const s = step ?? 1;
  if (unit === "%")       return { min: 0, max: 100,     step: s };
  if (unit === "días")    return { min: 0, max: 365,     step: s };
  if (unit === "meses")   return { min: 0, max: 36,      step: s };
  if (unit === "años")    return { min: 0, max: 20,      step: s };
  if (unit === "cab")     return { min: 0, max: 5000,    step: s };
  if (unit === "kg")      return { min: 0, max: 700,     step: s };
  if (unit === "$/kg")    return { min: 0, max: 10000,   step: s };
  if (unit === "$/día")   return { min: 0, max: 30000,   step: s };
  if (unit === "$/mes")   return { min: 0, max: 150000,  step: s };
  if (unit === "$/cab")   return { min: 0, max: 2000000, step: s };
  if (unit === "km")      return { min: 0, max: 1500,    step: s }; // ← MEJORA 4: más km
  if (unit === "$/km")    return { min: 2500, max: 6000, step: s }; // ← MEJORA 4: rango precio flete
  if (unit === "kg INMAG" || unit === "kg/mes") return { min: 0, max: 30, step: s };
  if (unit === "kg/día")  return { min: 0, max: 3,       step: s };
  if (unit === "kg/ha")   return { min: 0, max: 300,     step: s };
  if (unit === "kg toros") return { min: 0, max: 10,     step: s };
  const mag = Math.max(value * 3, 5000000);
  return { min: 0, max: mag, step: s };
}

// ─── Field component (with long-press + decimal fix) ─────────────────────────
function Field({ label, value, onChange, unit, hint, highlight, readOnly, step, sliderMax, noSlider, minVal, compact }) {
  const s = step ?? 1;
  const minV = minVal ?? 0;
  const numVal = Number(value) || 0;
  // Local string state so user can clear the field while typing
  const [inputStr, setInputStr] = useState(null); // null = use prop value

  const handleChange = (raw) => {
    if (!onChange) return;
    let v = Math.max(minV, Number(raw));
    // MEJORA 2: fix decimal floating point para pasos de 0.1
    if (s < 1) {
      v = Math.round(v * 10) / 10;
    }
    onChange(v);
  };

  const handleInputChange = (e) => {
    const raw = e.target.value;
    setInputStr(raw); // only update local display — don't commit yet
  };

  const handleInputBlur = () => {
    const raw = inputStr;
    setInputStr(null);
    if (raw === '' || raw === null) {
      onChange && onChange(minV);
      return;
    }
    if (!onChange) return;
    let v = Math.max(minV, Number(raw));
    if (s < 1) v = Math.round(v * 10) / 10;
    if (!isNaN(v)) onChange(v);
  };

  // MEJORA 3: Long-press handlers
  const incFn = useCallback(() => {
    if (s < 1) {
      onChange(Math.round((numVal + s) * 10) / 10);
    } else {
      onChange(numVal + s);
    }
  }, [numVal, s, onChange]);

  const decFn = useCallback(() => {
    if (s < 1) {
      onChange(Math.max(minV, Math.round((numVal - s) * 10) / 10));
    } else {
      onChange(Math.max(minV, numVal - s));
    }
  }, [numVal, s, minV, onChange]);

  const incPress = useLongPress(incFn);
  const decPress = useLongPress(decFn);

  const reset = () => handleChange(minV);

  const sliderCfg = getSliderConfig(unit, s, numVal);
  const sliderMax_ = sliderMax ?? sliderCfg.max;

  const accent = highlight
    ? { border: "border-emerald-400", bg: "bg-emerald-50", text: "text-emerald-800", ring: "focus:ring-emerald-400/50 focus:border-emerald-500", btn: "bg-emerald-500 hover:bg-emerald-600 text-white active:bg-emerald-700", sliderClass: "" }
    : { border: "border-slate-200", bg: "bg-white", text: "text-slate-800", ring: "focus:ring-emerald-400/50 focus:border-emerald-400", btn: "bg-slate-800 hover:bg-slate-900 text-white active:bg-black", sliderClass: "" };

  if (readOnly) {
    return (
      <div className="flex flex-col gap-1">
        <label className="text-xs font-semibold tracking-wider uppercase text-slate-500">{label}</label>
        <div className={`w-full rounded-lg border ${accent.border} ${accent.bg} px-3 py-2.5 text-sm font-mono ${accent.text} opacity-60 cursor-not-allowed`}>
          {numVal} {unit && <span className="text-xs text-slate-400 ml-1">{unit}</span>}
        </div>
        {hint && <p className="text-xs text-slate-400 italic">{hint}</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <label className="text-xs font-semibold tracking-wider uppercase text-slate-500">{label}</label>
        <button onClick={reset} title="Poner en cero"
          className="text-xs font-black bg-gradient-to-r from-orange-400 to-red-400 hover:from-orange-500 hover:to-red-500 text-white border-0 transition-all px-2 py-0.5 rounded-lg leading-none tabular-nums select-none shadow-sm active:scale-95">×0</button>
      </div>

      <div className={`flex items-stretch rounded-xl border ${accent.border} overflow-hidden shadow-sm`}>
        {/* Decrement con long-press */}
        <button {...decPress}
          className={`${accent.btn} flex items-center justify-center ${compact ? "w-8 min-h-[40px] text-base" : "w-9 min-h-[44px] text-base"} shrink-0 font-black transition-all active:scale-95 border-r ${accent.border} touch-manipulation select-none`}
          aria-label="Reducir">−</button>

        <div className="relative flex-1 min-w-0">
          <input type="number" min={minV} step={s}
            value={inputStr !== null ? inputStr : value}
            onChange={handleInputChange}
            onBlur={handleInputBlur}
            onFocus={(e) => { setInputStr(String(value)); e.target.select(); }}
            onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); }}
            className={`w-full h-full ${accent.bg} ${accent.text} ${compact ? "px-1 py-2.5 text-sm" : "px-1 py-2.5 text-base"} font-mono font-semibold text-center
              [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none
              focus:outline-none focus:ring-2 ${accent.ring} transition-all`} />
        </div>

        {unit && (
          <span className={`${accent.bg} ${accent.text} opacity-60 flex items-center ${compact ? "px-1 text-xs" : "px-2 text-xs"} font-mono border-l ${accent.border} shrink-0 whitespace-nowrap`}>
            {unit}
          </span>
        )}

        {/* Increment con long-press */}
        <button {...incPress}
          className={`${accent.btn} flex items-center justify-center ${compact ? "w-8 min-h-[40px] text-base" : "w-9 min-h-[44px] text-base"} shrink-0 font-black transition-all active:scale-95 border-l ${accent.border} touch-manipulation select-none`}
          aria-label="Aumentar">+</button>
      </div>

      {/* MEJORA 7: slider styled via global CSS, grows on active */}
      {!noSlider && sliderMax_ > 0 && (() => {
        const sliderVal = Math.min(numVal, sliderMax_);
        const pct = sliderMax_ > sliderCfg.min
          ? ((sliderVal - sliderCfg.min) / (sliderMax_ - sliderCfg.min)) * 100
          : 0;
        return (
          <input type="range"
            min={sliderCfg.min}
            max={sliderMax_}
            step={s}
            value={sliderVal}
            onChange={(e) => handleChange(e.target.value)}
            className="w-full touch-manipulation"
            style={{
              accentColor: "#10b981",
              background: `linear-gradient(to right, #10b981 ${pct}%, #d1fae5 ${pct}%)`
            }}
          />
        );
      })()}

      {hint && <p className="text-xs text-slate-400 italic leading-tight">{hint}</p>}
    </div>
  );
}

function SectionTitle({ children, icon, color = "text-emerald-600" }) {
  return (
    <div className="flex items-center gap-2.5 mb-4 mt-1 section-enter">
      {icon && <span className="text-lg">{icon}</span>}
      <h3 className="text-[15px] font-bold tracking-tight text-[#163049]" style={{ fontFamily: "'Space Grotesk','Plus Jakarta Sans',sans-serif" }}>{children}</h3>
      <div className="flex-1 h-px" style={{ background: "#E6EBE5" }} />
    </div>
  );
}

function KpiCard({ label, value, sub, color = "text-slate-800", bg = "bg-white", border = "border-slate-200", large }) {
  return (
    <div className={`rounded-[20px] border p-4 flex flex-col gap-1 card-hover kpi-pop ${bg} ${border}`}>
      <span className="text-[11px] font-extrabold tracking-wider uppercase text-slate-400">{label}</span>
      <span className={`font-black tabular-nums value-update ${large ? "text-3xl" : "text-[26px]"} ${color}`} style={{ fontFamily: "'Space Grotesk','Plus Jakarta Sans',sans-serif" }}>{value}</span>
      {sub && <span className="text-xs text-slate-400 leading-tight">{sub}</span>}
    </div>
  );
}

function Divider() { return <div className="my-6" style={{height:'1px',background:'#E6EBE5'}} />; }

// ─── Botón Fijar (Guardar configuración) ──────────────────────────────────────
function SaveButton({ onSave, saving, saved }) {
  return (
    <button
      onClick={onSave}
      disabled={saving}
      className={`flex items-center gap-2 px-5 py-2.5 rounded-xl font-black text-sm transition-all shadow-md select-none
        ${saved
          ? "bg-emerald-500 text-white border-2 border-emerald-600 scale-95"
          : saving
          ? "bg-slate-200 text-slate-400 border-2 border-slate-300 cursor-wait"
          : "bg-white text-emerald-700 border-2 border-emerald-400 hover:bg-emerald-50 hover:border-emerald-500 active:scale-95"
        }`}
    >
      {saving ? (
        <><span className="animate-spin">⏳</span> Guardando...</>
      ) : saved ? (
        <><span>✅</span> ¡Fijado!</>
      ) : (
        <><span>📌</span> Fijar</>
      )}
    </button>
  );
}

// ─── Inflation Indicator ──────────────────────────────────────────────────────
function InflationIndicator({ precioCompra, precioVenta, inflacionMensual, meses, label }) {
  const variacionNominal = precioCompra > 0 ? ((precioVenta - precioCompra) / precioCompra) * 100 : 0;
  const inflacionAcumulada = (Math.pow(1 + inflacionMensual / 100, meses) - 1) * 100;
  const delta = variacionNominal - inflacionAcumulada;
  const status =
    Math.abs(delta) < 0.5
      ? { label: "Empata inflación", color: "text-amber-600", bg: "bg-amber-50", border: "border-amber-200", icon: "≈" }
      : delta > 0
      ? { label: "Le gana a la inflación", color: "text-emerald-700", bg: "bg-emerald-50", border: "border-emerald-200", icon: "▲" }
      : { label: "Pierde contra la inflación", color: "text-red-600", bg: "bg-red-50", border: "border-red-200", icon: "▼" };
  return (
    <div className={`rounded-xl border p-4 space-y-3 ${status.bg} ${status.border}`}>
      <div className="flex items-center justify-between">
        <p className="text-xs font-black uppercase tracking-widest text-slate-500">📈 Inflación — {label}</p>
        <span className={`text-xs font-bold px-2.5 py-1 rounded-full border ${status.bg} ${status.border} ${status.color}`}>
          {status.icon} {status.label}
        </span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="bg-white/70 rounded-lg p-2.5 border border-white">
          <p className="text-xs text-slate-500 font-semibold uppercase tracking-wider">Var. Nominal</p>
          <p className={`font-mono font-bold text-lg ${variacionNominal >= 0 ? "text-slate-700" : "text-red-500"}`}>{fmtPct(variacionNominal)}</p>
          <p className="text-xs text-slate-400">precio carne</p>
        </div>
        <div className="bg-white/70 rounded-lg p-2.5 border border-white">
          <p className="text-xs text-slate-500 font-semibold uppercase tracking-wider">Inflación ({fmt(meses, 1)} m)</p>
          <p className="font-mono font-bold text-lg text-orange-600">{fmtPct(inflacionAcumulada)}</p>
          <p className="text-xs text-slate-400">acumulada</p>
        </div>
        <div className={`rounded-lg p-2.5 border border-white/50 ${status.bg}`}>
          <p className="text-xs text-slate-500 font-semibold uppercase tracking-wider">Diferencial</p>
          <p className={`font-mono font-bold text-xl ${status.color}`}>{fmtPct(delta)}</p>
          <p className={`text-xs font-semibold ${status.color}`}>variación real</p>
        </div>
      </div>
    </div>
  );
}

// ─── Toggle Switch ────────────────────────────────────────────────────────────
function ToggleSwitch({ on, onToggle, label }) {
  return (
    <button onClick={onToggle}
      className="flex items-center gap-2 select-none group"
      title={on ? "Activo — clic para desactivar" : "Inactivo — clic para activar"}>
      <div className={`relative w-12 h-6 rounded-full transition-all duration-300 shadow-inner
        ${on
          ? "bg-gradient-to-r from-emerald-400 to-emerald-600 shadow-emerald-200"
          : "bg-slate-200"}`}>
        <div className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full shadow-md transition-all duration-300
          ${on ? "translate-x-6 bg-white shadow-emerald-300" : "translate-x-0 bg-white"}`}
          style={{transition:"transform 0.3s cubic-bezier(0.34,1.56,0.64,1)"}} />
      </div>
      <span className={`text-xs font-bold transition-all duration-200
        ${on ? "text-emerald-700" : "text-slate-400"}`}>{label}</span>
    </button>
  );
}

// ─── Gastos Comerciales ───────────────────────────────────────────────────────
function GastosComerciales({ gastos, setGastos }) {
  const set = (k) => (v) => setGastos((p) => ({ ...p, [k]: v }));

  // Totales visibles (0 cuando el toggle está off)
  const fleteCompra = gastos.fleteCompraOn ? gastos.kmCompra * gastos.precioKmCompra : 0;
  const fleteVenta  = gastos.fleteVentaOn  ? gastos.kmVenta  * gastos.precioKmVenta  : 0;

  // Toggles independientes del valor numérico
  const toggleFlete = (tipo) => () =>
    setGastos((p) => ({
      ...p,
      [tipo === "compra" ? "fleteCompraOn" : "fleteVentaOn"]:
        !p[tipo === "compra" ? "fleteCompraOn" : "fleteVentaOn"],
    }));

  const toggleComision = (tipo) => () =>
    setGastos((p) => ({
      ...p,
      [tipo === "compra" ? "comisionCompraOn" : "comisionVentaOn"]:
        !p[tipo === "compra" ? "comisionCompraOn" : "comisionVentaOn"],
    }));

  const FleteBlock = ({ tipo }) => {
    const onKey  = tipo === "compra" ? "fleteCompraOn"  : "fleteVentaOn";
    const kmKey  = tipo === "compra" ? "kmCompra"       : "kmVenta";
    const pkmKey = tipo === "compra" ? "precioKmCompra" : "precioKmVenta";
    const label  = tipo === "compra" ? "Flete Compra"   : "Flete Venta";
    const icon   = tipo === "compra" ? "🚛"             : "🚚";
    const on     = gastos[onKey];
    const flete  = on ? gastos[kmKey] * gastos[pkmKey] : 0;
    return (
      <div className={`rounded-2xl border-2 p-3.5 transition-all duration-300 ${on
        ? "bg-white border-sky-200 shadow-md shadow-sky-50"
        : "bg-slate-50 border-slate-100"}`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-base">{icon}</span>
            <span className={`text-xs font-black uppercase tracking-widest transition-colors ${on ? "text-sky-700" : "text-slate-400"}`}>{label}</span>
            {on && <span className="text-xs font-bold bg-sky-100 text-sky-600 px-2 py-0.5 rounded-full border border-sky-200 animate-pulse">{fmtMoney(flete)}</span>}
          </div>
          <ToggleSwitch on={on} onToggle={toggleFlete(tipo)} label={on ? "Activo" : "Off"} />
        </div>
        <div className={`overflow-hidden transition-all duration-300 ease-in-out ${on ? "max-h-60 opacity-100 mt-3" : "max-h-0 opacity-0"}`}>
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <Field label={`KM ${tipo}`} value={gastos[kmKey]} onChange={set(kmKey)} unit="km" step={10} sliderMax={1500} />
              <Field label="Precio / km" value={gastos[pkmKey]} onChange={set(pkmKey)} unit="$/km" step={50} />
            </div>
            <div className="rounded-xl bg-sky-50 border border-sky-200 px-3 py-2.5 flex justify-between items-center">
              <span className="text-xs text-sky-600 font-bold uppercase tracking-wider">Flete total</span>
              <span className="font-mono font-black text-sky-800 text-base">{fmtMoney(flete)}</span>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const ComisionBlock = ({ tipo }) => {
    const onKey = tipo === "compra" ? "comisionCompraOn" : "comisionVentaOn";
    const key   = tipo === "compra" ? "comisionCompra"   : "comisionVenta";
    const label = tipo === "compra" ? "Comisión Compra"  : "Comisión Venta";
    const icon  = tipo === "compra" ? "📋"               : "📄";
    const on    = gastos[onKey];
    return (
      <div className={`rounded-2xl border-2 p-3.5 transition-all duration-300 ${on
        ? "bg-white border-emerald-200 shadow-md shadow-emerald-50"
        : "bg-slate-50 border-slate-100"}`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-base">{icon}</span>
            <span className={`text-xs font-black uppercase tracking-widest transition-colors ${on ? "text-emerald-700" : "text-slate-400"}`}>{label}</span>
            {on && <span className="text-xs font-bold bg-emerald-100 text-emerald-600 px-2 py-0.5 rounded-full border border-emerald-200 animate-pulse">{gastos[key]}%</span>}
          </div>
          <ToggleSwitch on={on} onToggle={toggleComision(tipo)} label={on ? "Activo" : "Off"} />
        </div>
        <div className={`overflow-hidden transition-all duration-300 ease-in-out ${on ? "max-h-40 opacity-100 mt-3" : "max-h-0 opacity-0"}`}>
          <Field label="Porcentaje" value={gastos[key]} onChange={set(key)} unit="%" step={0.5} sliderMax={5} />
        </div>
      </div>
    );
  };

  return (
    <div className="rounded-2xl border-2 border-slate-200 bg-gradient-to-br from-slate-50 to-white p-4 space-y-3 shadow-lg">
      <div className="flex items-center gap-2">
        <span className="w-7 h-7 rounded-lg bg-gradient-to-br from-slate-700 to-slate-900 flex items-center justify-center text-sm shadow-sm">🧾</span>
        <p className="text-xs font-black uppercase tracking-widest text-slate-700">Gastos Comerciales</p>
        <span className="text-xs text-slate-400 normal-case">— activá los que apliquen</span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <FleteBlock tipo="compra" />
        <ComisionBlock tipo="compra" />
        <FleteBlock tipo="venta" />
        <ComisionBlock tipo="venta" />
      </div>
      <div className="flex flex-wrap gap-2 pt-1">
        {[
          { label: `Flete compra ${fmtMoney(fleteCompra)}`,  on: gastos.fleteCompraOn },
          { label: `Com. compra ${gastos.comisionCompra}%`,  on: gastos.comisionCompraOn },
          { label: `Flete venta ${fmtMoney(fleteVenta)}`,    on: gastos.fleteVentaOn },
          { label: `Com. venta ${gastos.comisionVenta}%`,    on: gastos.comisionVentaOn },
        ].map(({ label, on }) => (
          <span key={label} className={`text-xs px-2.5 py-1 rounded-full font-semibold border transition-all
            ${on ? "bg-red-50 border-red-200 text-red-600" : "bg-slate-100 border-slate-200 text-slate-400 line-through"}`}>
            {label}
          </span>
        ))}
      </div>
      <p className="text-xs text-slate-400 italic">Compra → suma a la inversión · Venta → se resta del ingreso bruto</p>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// COMPONENTE REUTILIZABLE: PLAN DE PAGO (financiamiento diferido)
// ═══════════════════════════════════════════════════════════════════════════
// Divide un monto total en plazos (contado / 30 / 60 / 90 días) y analiza el
// beneficio de pagar diferido: ahorro por inflación + rendimiento de invertir.
function PlanPago({ montoTotal, inflacionMensual = 4, color = "emerald" }) {
  const [abierto, setAbierto] = React.useState(false);
  // % en cada plazo. Default: todo contado.
  const [reparto, setReparto] = React.useState({ contado: 100, d30: 0, d60: 0, d90: 0 });
  const [tasaInversion, setTasaInversion] = React.useState(0); // % mensual que rinde el dinero si lo invertís (ej: plazo fijo)

  const COLORS = {
    emerald: { bg: "bg-emerald-50", border: "border-emerald-200", text: "text-emerald-700", btn: "bg-emerald-600 hover:bg-emerald-700", accent: "accent-emerald-500" },
    amber:   { bg: "bg-amber-50",   border: "border-amber-200",   text: "text-amber-700",   btn: "bg-amber-500 hover:bg-amber-600",   accent: "accent-amber-500" },
    blue:    { bg: "bg-blue-50",    border: "border-blue-200",    text: "text-blue-700",    btn: "bg-blue-600 hover:bg-blue-700",     accent: "accent-blue-500" },
    violet:  { bg: "bg-violet-50",  border: "border-violet-200",  text: "text-violet-700",  btn: "bg-violet-600 hover:bg-violet-700",  accent: "accent-violet-500" },
    sky:     { bg: "bg-sky-50",     border: "border-sky-200",     text: "text-sky-700",     btn: "bg-sky-600 hover:bg-sky-700",       accent: "accent-sky-500" },
  };
  const c = COLORS[color] || COLORS.emerald;

  const sumaPct = reparto.contado + reparto.d30 + reparto.d60 + reparto.d90;
  const fmtP = (n) => "$" + Math.round(n).toLocaleString("es-AR");

  // Plazos en meses para descuento
  const plazos = [
    { key: "contado", label: "Contado",   meses: 0 },
    { key: "d30",     label: "30 días",   meses: 1 },
    { key: "d60",     label: "60 días",   meses: 2 },
    { key: "d90",     label: "90 días",   meses: 3 },
  ];

  // Cálculo: para cada cuota, su valor presente (descontado por inflación)
  // y cuánto generaría si invierto ese dinero hasta la fecha de pago.
  const infl = inflacionMensual / 100;
  const tasa = tasaInversion / 100;

  let valorPresenteTotal = 0;   // lo que realmente "cuesta" hoy pagar diferido
  let rendimientoInversion = 0; // lo que ganás invirtiendo el dinero no desembolsado
  const detalle = plazos.map(p => {
    const monto = montoTotal * (reparto[p.key] || 0) / 100;
    // Valor presente: cuánto vale hoy esa cuota futura (inflación la licúa)
    const vp = monto / Math.pow(1 + infl, p.meses);
    valorPresenteTotal += vp;
    // Si invierto el monto de la cuota durante los meses hasta pagarla
    const rinde = tasa > 0 ? monto * (Math.pow(1 + tasa, p.meses) - 1) : 0;
    rendimientoInversion += rinde;
    return { ...p, monto, vp, ahorroInflacion: monto - vp, rinde };
  });

  const ahorroInflacionTotal = montoTotal - valorPresenteTotal;
  const costoRealHoy = valorPresenteTotal - rendimientoInversion; // lo más cercano al costo económico real
  const beneficioTotal = ahorroInflacionTotal + rendimientoInversion;
  const pctBeneficio = montoTotal > 0 ? (beneficioTotal / montoTotal) * 100 : 0;

  const setPct = (key, val) => {
    setReparto(prev => ({ ...prev, [key]: Math.max(0, Math.min(100, Number(val) || 0)) }));
  };

  if (!abierto) return (
    <button onClick={() => setAbierto(true)}
      className={`w-full flex items-center justify-center gap-2 px-4 py-3 rounded-2xl border-2 ${c.border} ${c.bg} ${c.text} font-black text-sm transition-all active:scale-95`}>
      💳 Analizar plan de pago (contado / 30 / 60 / 90 días)
    </button>
  );

  return (
    <div className={`border-2 ${c.border} rounded-3xl overflow-hidden`}>
      <div className={`px-4 py-3 ${c.bg} flex items-center justify-between`}>
        <div className="flex items-center gap-2">
          <span className="text-xl">💳</span>
          <div>
            <p className={`text-xs font-black uppercase tracking-widest ${c.text}`}>Plan de pago diferido</p>
            <p className="text-xs text-slate-500">Total a financiar: {fmtP(montoTotal)}</p>
          </div>
        </div>
        <button onClick={() => setAbierto(false)} className="text-slate-400 hover:text-slate-600 font-black text-sm px-2">✕</button>
      </div>

      <div className="p-4 space-y-4">
        {/* Reparto por plazo */}
        <div>
          <p className="text-xs font-black uppercase tracking-widest text-slate-400 mb-2">¿Cómo dividís el pago?</p>
          <div className="space-y-3">
            {plazos.map(p => (
              <div key={p.key} className="flex items-center gap-3">
                <span className="text-xs font-bold text-slate-600 w-16">{p.label}</span>
                <input type="range" min="0" max="100" step="5" value={reparto[p.key]}
                  onChange={e => setPct(p.key, e.target.value)}
                  className={`flex-1 ${c.accent}`} />
                <div className="flex items-center gap-1 w-20">
                  <input type="number" value={reparto[p.key]} onChange={e => setPct(p.key, e.target.value)}
                    className={`w-14 border-2 ${c.border} rounded-lg px-2 py-1 text-sm text-right font-mono`} />
                  <span className="text-xs text-slate-400">%</span>
                </div>
                <span className="text-xs font-mono text-slate-500 w-24 text-right">{fmtP(montoTotal * (reparto[p.key]||0) / 100)}</span>
              </div>
            ))}
          </div>
          {sumaPct !== 100 && (
            <p className={`text-xs font-bold mt-2 ${sumaPct > 100 ? "text-red-500" : "text-amber-600"}`}>
              ⚠️ La suma de los plazos es {sumaPct}% — tiene que dar 100%
            </p>
          )}
        </div>

        {/* Tasa de inversión */}
        <div className={`${c.bg} rounded-xl p-3`}>
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-bold text-slate-600">¿Cuánto rinde tu plata si la invertís?</p>
              <p className="text-xs text-slate-400">Plazo fijo, dólar, etc. — % mensual</p>
            </div>
            <div className="flex items-center gap-1">
              <input type="number" value={tasaInversion} onChange={e => setTasaInversion(Math.max(0, Number(e.target.value) || 0))}
                step="0.5" className={`w-16 border-2 ${c.border} rounded-lg px-2 py-1.5 text-sm text-right font-mono`} />
              <span className="text-xs text-slate-400">%/mes</span>
            </div>
          </div>
        </div>

        {/* Resultados (solo si reparto válido) */}
        {sumaPct === 100 && (
          <div className="space-y-3">
            {/* Cronograma */}
            <div className="overflow-hidden rounded-xl border border-slate-200">
              <table className="w-full text-xs">
                <thead className={`${c.bg}`}>
                  <tr className="text-slate-500">
                    <th className="text-left py-2 px-3 font-black">Plazo</th>
                    <th className="text-right py-2 px-2 font-black">Pagás</th>
                    <th className="text-right py-2 px-2 font-black">Vale hoy</th>
                    <th className="text-right py-2 px-3 font-black">Ahorrás</th>
                  </tr>
                </thead>
                <tbody>
                  {detalle.filter(d => d.monto > 0).map(d => (
                    <tr key={d.key} className="border-t border-slate-100">
                      <td className="py-2 px-3 font-bold text-slate-700">{d.label}</td>
                      <td className="py-2 px-2 text-right font-mono text-slate-600">{fmtP(d.monto)}</td>
                      <td className="py-2 px-2 text-right font-mono text-slate-500">{fmtP(d.vp)}</td>
                      <td className={`py-2 px-3 text-right font-mono font-bold ${c.text}`}>{d.ahorroInflacion > 0 ? fmtP(d.ahorroInflacion) : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Beneficios */}
            <div className="grid grid-cols-2 gap-2">
              <div className={`${c.bg} rounded-xl p-3 text-center border ${c.border}`}>
                <p className="text-xs text-slate-500">Ahorro por inflación</p>
                <p className={`text-xl font-black ${c.text} font-mono`}>{fmtP(ahorroInflacionTotal)}</p>
                <p className="text-xs text-slate-400">las cuotas futuras valen menos</p>
              </div>
              <div className={`${c.bg} rounded-xl p-3 text-center border ${c.border}`}>
                <p className="text-xs text-slate-500">Rinde si lo invertís</p>
                <p className={`text-xl font-black ${c.text} font-mono`}>{tasaInversion > 0 ? fmtP(rendimientoInversion) : "—"}</p>
                <p className="text-xs text-slate-400">{tasaInversion > 0 ? `a ${tasaInversion}%/mes` : "cargá una tasa arriba"}</p>
              </div>
            </div>

            {/* Total */}
            <div className={`rounded-2xl p-4 text-white text-center ${c.btn.split(" ")[0]}`}>
              <p className="text-xs uppercase tracking-widest opacity-80 font-black">Beneficio total de pagar diferido</p>
              <p className="text-3xl font-black font-mono mt-1">{fmtP(beneficioTotal)}</p>
              <p className="text-xs opacity-80 mt-1">
                Equivale a un {pctBeneficio.toFixed(1)}% de descuento real sobre el precio de lista
              </p>
            </div>

            <p className="text-xs text-slate-400 text-center leading-relaxed">
              💡 Pagar a plazo, con inflación de {inflacionMensual}%/mes, te conviene mientras el vendedor
              no te recargue más que ese {pctBeneficio.toFixed(1)}% por financiarte.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// MÓDULO: PODER DE COMPRA
// ═══════════════════════════════════════════════════════════════════════════
function PoderDeCompra({ onGuardar, onToast, initialVenta, onAgregarAlCampo }) {
  const gastos = useGastos(); // lee del store global — reactivo
  const inflacionMensual = useStore(vacaStore, s => s.global?.inflacionMensual ?? 4);
  const [venta, setVenta] = useState(initialVenta || { cantidad: 100, pesoPromedio: 430, precioKg: (vacaStore.getState().global.precioNovilloInmag ?? 2200) });
  const [compra, setCompra] = useState({ pesoAnimal: 200, precioKg: (vacaStore.getState().global.precioInvernada ?? 1800) });
  const setV = (k) => (v) => setVenta((p) => ({ ...p, [k]: v }));
  const setC = (k) => (v) => setCompra((p) => ({ ...p, [k]: v }));

  const calc = useMemo(() => {
    const ingresoBrutoVenta = venta.cantidad * venta.pesoPromedio * venta.precioKg;
    const fleteVentaCalc = gastos.fleteVentaOn ? gastos.kmVenta * gastos.precioKmVenta : 0;
    const fleteCompraCalc = gastos.fleteCompraOn ? gastos.kmCompra * gastos.precioKmCompra : 0;
    const comisionVentaPct = gastos.comisionVentaOn ? gastos.comisionVenta / 100 : 0;
    const comisionCompraPct = gastos.comisionCompraOn ? gastos.comisionCompra / 100 : 0;
    const gastoComisionVenta = ingresoBrutoVenta * comisionVentaPct;
    const ingresoNetoVenta = ingresoBrutoVenta - fleteVentaCalc - gastoComisionVenta;
    const precioAnimalBruto = compra.pesoAnimal * compra.precioKg;
    const costoUnitarioBruto = precioAnimalBruto * (1 + comisionCompraPct);
    const cabezasComprables = costoUnitarioBruto > 0
      ? Math.floor((ingresoNetoVenta - fleteCompraCalc) / costoUnitarioBruto)
      : 0;
    const costoRealTotal = cabezasComprables * costoUnitarioBruto + fleteCompraCalc;
    const sobrante = ingresoNetoVenta - costoRealTotal;
    const relacionVentaCompra = venta.cantidad > 0 ? cabezasComprables / venta.cantidad : 0;
    return { ingresoBrutoVenta, ingresoNetoVenta, costoUnitarioBruto, cabezasComprables, costoRealTotal, sobrante, relacionVentaCompra };
  }, [venta, compra, gastos]);

  const ratio = calc.relacionVentaCompra;
  const ratioColor = ratio >= 1.3 ? "text-emerald-600" : ratio >= 1 ? "text-amber-600" : "text-red-500";
  const ratioHex = ratio >= 1.3 ? "#5BD67C" : ratio >= 1 ? "#F4C152" : "#F08A8A";
  const comisionCompraPct = gastos.comisionCompraOn ? gastos.comisionCompra / 100 : 0;
  const fleteCompraCalc = gastos.fleteCompraOn ? gastos.kmCompra * gastos.precioKmCompra : 0;

  return (
    <div className="rounded-3xl border p-5 md:p-6 space-y-5 card-hover" style={{ background: "#fff", borderColor: "#E6EBE5" }}>
      <div className="flex items-center gap-3">
        <span className="w-11 h-11 flex items-center justify-center text-xl shrink-0" style={{ borderRadius: 16, background: "#E9F4EC", color: "#2F9D4E" }}>⇄</span>
        <div>
          <p className="text-lg font-bold tracking-tight" style={{ fontFamily: "'Space Grotesk','Plus Jakarta Sans',sans-serif", color: "#163049" }}>Poder de Compra — Triangulación Venta / Compra</p>
          <p className="text-xs" style={{ color: "#66767B" }}>¿Si vendo X, cuántos Y puedo comprar? Los gastos comerciales se aplican automáticamente.</p>
        </div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-xl border p-4 space-y-3 section-sky">
          <p className="text-xs font-black uppercase tracking-widest" style={{ color: "#2F9D4E" }}>📤 Origen — Animales que Vendo</p>
          <div className="grid grid-cols-1 gap-3">
            <Field label="Cantidad" value={venta.cantidad} onChange={setV("cantidad")} unit="cab" />
            <Field label="Peso prom." value={venta.pesoPromedio} onChange={setV("pesoPromedio")} unit="kg" />
            <Field label="Precio venta" value={venta.precioKg} onChange={setV("precioKg")} unit="$/kg" step={50} />
          </div>
          <div className="rounded-lg bg-sky-50 border border-sky-100 p-3 space-y-1">
            <div className="flex justify-between text-xs text-slate-500">
              <span>Ingreso bruto</span><span className="font-mono font-semibold">{fmtMoney(calc.ingresoBrutoVenta)}</span>
            </div>
            <div className="flex justify-between text-xs text-red-400">
              <span>− Flete + comisión venta{gastos.comisionVentaOn ? ` (${gastos.comisionVenta}%)` : ""}</span>
              <span className="font-mono">−{fmtMoney(calc.ingresoBrutoVenta - calc.ingresoNetoVenta)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold border-t border-sky-200 pt-1 text-sky-800">
              <span>= Ingreso neto disponible</span><span className="font-mono">{fmtMoney(calc.ingresoNetoVenta)}</span>
            </div>
          </div>
        </div>
        <div className="rounded-xl border p-4 space-y-3 section-sky">
          <p className="text-xs font-black uppercase tracking-widest" style={{ color: "#2374B5" }}>📥 Destino — Animales que Compro</p>
          <div className="grid grid-cols-1 gap-3">
            <Field label="Peso del animal" value={compra.pesoAnimal} onChange={setC("pesoAnimal")} unit="kg" />
            <Field label="Precio compra" value={compra.precioKg} onChange={setC("precioKg")} unit="$/kg" step={50} />
          </div>
          <div className="rounded-lg bg-sky-50 border border-sky-100 p-3 space-y-1">
            <div className="flex justify-between text-xs text-slate-500">
              <span>Precio animal</span><span className="font-mono font-semibold">{fmtMoney(compra.pesoAnimal * compra.precioKg)}</span>
            </div>
            <div className="flex justify-between text-xs text-red-400">
              <span>+ Comisión compra{gastos.comisionCompraOn ? ` (${gastos.comisionCompra}%)` : ""}</span>
              <span className="font-mono">+{fmtMoney(compra.pesoAnimal * compra.precioKg * comisionCompraPct)}</span>
            </div>
            <div className="flex justify-between text-sm font-bold border-t border-sky-200 pt-1 text-sky-800">
              <span>= Costo real / cabeza</span><span className="font-mono">{fmtMoney(calc.costoUnitarioBruto)}</span>
            </div>
          </div>
        </div>
      </div>
      <div className="rounded-2xl p-6 flex flex-col md:flex-row items-center gap-6 relative overflow-hidden" style={{ background: "linear-gradient(150deg,#163D44,#0F2E34)" }}>
        <div className="absolute rounded-full" style={{ top:-30, right:-20, width:160, height:160, background:"rgba(70,194,102,.15)" }} />
        <div className="flex-1 text-center md:text-left relative">
          <p className="text-[11px] font-extrabold uppercase tracking-widest" style={{ color:"#9FC4C2", margin:0 }}>Resultado de la Triangulación</p>
          <p className="text-sm" style={{ color:"#BCD2D2", margin:"4px 0 0" }}>Con la venta de <span className="font-black text-white">{fmt(venta.cantidad)} novillos</span> podés reponer</p>
          <p className="font-black text-6xl" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif", color: ratioHex, margin:"4px 0", lineHeight:1 }}>{calc.cabezasComprables > 0 ? fmt(calc.cabezasComprables) : "—"}</p>
          <p className="text-sm" style={{ color:"#BCD2D2", margin:0 }}>terneros — relación <span className="font-black" style={{ color: ratioHex }}>{fmt(ratio, 2)}:1</span></p>
        </div>
        <div className="shrink-0 grid grid-cols-2 gap-3 w-full md:w-auto relative">
          <div className="rounded-xl px-4 py-3 text-center" style={{ background:"rgba(255,255,255,.08)", border:"1px solid rgba(255,255,255,.14)" }}>
            <p className="text-[10px] uppercase tracking-wider font-bold" style={{ color:"#9FC4C2", margin:0 }}>Sobrante</p>
            <p className="font-black text-xl" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif", color: calc.sobrante >= 0 ? "#5BD67C" : "#F08A8A", margin:"2px 0 0" }}>{fmtMoney(calc.sobrante)}</p>
          </div>
          <div className="rounded-xl px-4 py-3 text-center" style={{ background:"rgba(255,255,255,.08)", border:"1px solid rgba(255,255,255,.14)" }}>
            <p className="text-[10px] uppercase tracking-wider font-bold" style={{ color:"#9FC4C2", margin:0 }}>Flete compra</p>
            <p className="font-black text-xl text-white" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif", margin:"2px 0 0" }}>{fmtMoney(fleteCompraCalc)}</p>
            <p className="text-[10px]" style={{ color:"#7FA5A4", margin:"2px 0 0" }}>incluido en cálculo</p>
          </div>
        </div>
      </div>

      {/* Plan de pago diferido */}
      <PlanPago montoTotal={calc.costoRealTotal} inflacionMensual={inflacionMensual} color="sky" />

      {/* Asesor IA — Poder de Compra */}
      <AsesorIA
        color="blue"
        titulo="Análisis del poder de compra"
        placeholder="Ej: ¿Es buen momento para comprar? ¿Qué relación ternero/novillo conviene? ¿Cuándo vender?"
        contexto={[
          `Poder de Compra — triangulación venta/compra`,
          `Venta: ${venta.cantidad} cab × ${venta.pesoPromedio} kg × $${venta.precioKg}/kg = ${fmtMoney(calc.ingresoBrutoVenta)}`,
          `Ingreso neto de venta: ${fmtMoney(calc.ingresoNetoVenta)}`,
          `Compra: ${compra.pesoAnimal} kg/cab × $${compra.precioKg}/kg = $${Math.round(calc.costoUnitarioBruto).toLocaleString("es-AR")}/animal`,
          `Cabezas comprables: ${calc.cabezasComprables} cab`,
          `Relación venta/compra: ${calc.relacionVentaCompra.toFixed(2)} (${calc.relacionVentaCompra >= 1.3 ? "excelente" : calc.relacionVentaCompra >= 1 ? "aceptable" : "peligroso"})`,
          `Sobrante: ${fmtMoney(calc.sobrante)}`,
        ].join("\n")}
      />

      {/* Guardar simulación */}
      <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
        <BotonExportarPDF color="sky"
          titulo="Poder de Compra — Triangulación Venta / Compra"
          subtitulo={`Vendo ${fmt(venta.cantidad)} cab para comprar ${fmt(calc.cabezasComprables)} cab`}
          secciones={[
            { grupo: "Venta (lo que liquidás)" },
            { label: "Cantidad", value: `${fmt(venta.cantidad)} cab` },
            { label: "Peso promedio", value: `${fmt(venta.pesoPromedio)} kg/cab` },
            { label: "Precio venta", value: `$${fmt(venta.precioKg)}/kg` },
            { label: "Kg totales vendidos", value: `${fmt(venta.cantidad * venta.pesoPromedio)} kg` },
            { label: "Ingreso bruto", value: fmtMoney(calc.ingresoBrutoVenta) },
            { label: "Comisión venta", value: gastos.comisionVentaOn ? `${gastos.comisionVenta}%` : "—" },
            { label: "Flete venta", value: gastos.fleteVentaOn ? `${gastos.kmVenta} km × $${gastos.precioKmVenta}` : "—" },
            { label: "Ingreso neto", value: fmtMoney(calc.ingresoNetoVenta), destacado: true, color: "#0369a1" },

            { grupo: "Compra (lo que adquirís)" },
            { label: "Peso animal", value: `${fmt(compra.pesoAnimal)} kg/cab` },
            { label: "Precio compra", value: `$${fmt(compra.precioKg)}/kg` },
            { label: "Comisión compra", value: gastos.comisionCompraOn ? `${gastos.comisionCompra}%` : "—" },
            { label: "Costo real por cabeza", value: fmtMoney(calc.costoUnitarioBruto) },
            { label: "Flete compra", value: gastos.fleteCompraOn ? `${gastos.kmCompra} km × $${gastos.precioKmCompra}` : "—" },
            { label: "Inversión total compra", value: fmtMoney(calc.costoRealTotal), destacado: true, color: "#0369a1" },

            { grupo: "Resultado" },
            { label: "Terneros comprables", value: `${fmt(calc.cabezasComprables)} cab`, destacado: true, color: "#065f46" },
            { label: "Relación venta/compra", value: `${fmt(calc.relacionVentaCompra, 2)}:1` },
            { label: "Dinero sobrante", value: fmtMoney(calc.sobrante), color: calc.sobrante >= 0 ? "#065f46" : "#dc2626" },
          ]}
        />
        {onAgregarAlCampo && calc.cabezasComprables > 0 && (
          <div className="rounded-2xl border-2 border-sky-200 bg-sky-50 p-4 space-y-3 mb-2">
            <p className="text-xs font-black uppercase tracking-widest text-sky-700">🚀 Ejecutar Movimiento — Agregar compra a Mi Campo</p>
            <p className="text-xs text-sky-600">Incorporar <span className="font-black">{Math.floor(calc.cabezasComprables)} animales</span> de {compra.pesoAnimal} kg — elegí la categoría:</p>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => onAgregarAlCampo({ categoria:"terneros-compra-machos", cantidad: Math.floor(calc.cabezasComprables) })}
                className="bg-sky-600 hover:bg-sky-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Recría — machos compra
              </button>
              <button onClick={() => onAgregarAlCampo({ categoria:"terneros-compra-hembras", cantidad: Math.floor(calc.cabezasComprables) })}
                className="bg-indigo-600 hover:bg-indigo-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Recría — hembras compra
              </button>
              <button onClick={() => onAgregarAlCampo({ categoria:"novillos-campo", cantidad: Math.floor(calc.cabezasComprables) })}
                className="bg-amber-600 hover:bg-amber-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Terminación campo
              </button>
              <button onClick={() => onAgregarAlCampo({ categoria:"vacas", cantidad: Math.floor(calc.cabezasComprables) })}
                className="bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Cría — vacas
              </button>
            </div>
          </div>
        )}
        <BotonGuardarSim color="sky" onToast={onToast} onGuardar={() => onGuardar({
          tab: "poder",
          nombre: `Triangulación: ${fmt(venta.cantidad)} nov ${fmt(venta.pesoPromedio)}kg → ${fmt(calc.cabezasComprables)} terneros`,
          kpiLabel: "Cabezas",
          kpiValue: fmt(calc.cabezasComprables),
          params: [
            { label: "Cant. vendidos", value: `${fmt(venta.cantidad)} cab` },
            { label: "Peso prom. venta", value: `${fmt(venta.pesoPromedio)} kg` },
            { label: "Precio venta", value: `$${fmt(venta.precioKg)}/kg` },
            { label: "Peso animal compra", value: `${fmt(compra.pesoAnimal)} kg` },
            { label: "Precio compra", value: `$${fmt(compra.precioKg)}/kg` },
            { label: "Flete compra", value: gastos.fleteCompraOn ? `${fmt(gastos.kmCompra)} km × $${fmt(gastos.precioKmCompra)}/km` : "Desactivado" },
            { label: "Flete venta", value: gastos.fleteVentaOn ? `${fmt(gastos.kmVenta)} km × $${fmt(gastos.precioKmVenta)}/km` : "Desactivado" },
            { label: "Com. compra", value: gastos.comisionCompraOn ? `${gastos.comisionCompra}%` : "Desactivado" },
            { label: "Com. venta", value: gastos.comisionVentaOn ? `${gastos.comisionVenta}%` : "Desactivado" },
          ],
          detalle: [
            { label: "Ingreso bruto venta", value: fmtMoney(calc.ingresoBrutoVenta) },
            { label: "Ingreso neto disponible", value: fmtMoney(calc.ingresoNetoVenta) },
            { label: "Costo real / cabeza", value: fmtMoney(calc.costoUnitarioBruto) },
            { label: "Terneros comprables", value: fmt(calc.cabezasComprables) },
            { label: "Relación", value: `${fmt(calc.relacionVentaCompra, 2)}:1` },
            { label: "Sobrante", value: fmtMoney(calc.sobrante) },
          ],
        })} />
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB 1 — PROYECTO VIENTRES
// ═══════════════════════════════════════════════════════════════════════════
function ProyectoVientres({ onDescarte, onGuardar, onToast, initialInputs, onAgregarAlCampo }) {
  // Lee del store global — reactivo, sincronizado con Dashboard y Comparador
  const globalStore = useGlobal();
  const gastos      = useGastos();
  const { inmagVientres, precioNovilloInmag, inflacionMensual, dolar = 1420, tasaDescuento = 8 } = globalStore;
  const global = globalStore;
  const setGlobal = (p) => vacaStore.getState().setGlobal(p);

  const [tipoCompra, setTipoCompra] = useState("terneras");
  const [inputs, setInputs] = useState(initialInputs || {
    cantidad: 50,
    pesoCompra: 180,
    precioKgCompra: (vacaStore.getState().global.precioInvernada ?? 1800),
    precioBulto: 350000,
    mesesRecriaPreServicio: 15,
    anosVidaUtil: 6,
    kgIatf: 8,
    pctDestete: 85,
    pesoTerneroDestetado: 160,
    precioTerneroKg: 2000,
    pesoVacaDescarte: 380,
    precioDescarteSalidaKg: 1600,
    // MEJORA 5: Costo de Toros en kg (se aplica a terneras y vacas preñadas)
    kgToros: 3,
    // Suplementación Terneras
    mesesSuplTerneras: [],
    costoSuplTernerasMes: 12000,
    // Suplementación Vacas Preñadas
    mesesSuplVacas: [],
    costoSuplVacasMes: 15000,
    // Años de suplementación (de los años de vida útil, cuántos suplementás)
    anosSuplementacion: 6,
    // Creep Feeding terneros
    kreepOn: false,
    kreepMeses: 3,
    kreepCostoMes: 8000,
    kreepKgExtra: 15,
  });
  const set = (k) => (v) => setInputs((p) => ({ ...p, [k]: v }));

  const calc = useMemo(() => {
    const inversionInicial =
      tipoCompra === "terneras"
        ? inputs.cantidad * inputs.pesoCompra * inputs.precioKgCompra
        : inputs.cantidad * inputs.precioBulto;

    const costoRecriaPreServicio = inmagVientres * precioNovilloInmag * inputs.mesesRecriaPreServicio * inputs.cantidad;
    const mesesTotalesVida = inputs.anosVidaUtil * 12;
    const costoPastoreoVida = inmagVientres * precioNovilloInmag * mesesTotalesVida * inputs.cantidad;
    const costoIatfTotal = inputs.kgIatf * precioNovilloInmag * inputs.anosVidaUtil * inputs.cantidad;

    // MEJORA 5: Costo de toros anual (kg × precio INMAG × años × cabezas)
    const costoTorosAnual = inputs.kgToros * precioNovilloInmag * inputs.cantidad;
    const costoTorosTotal = costoTorosAnual * inputs.anosVidaUtil;

    // Suplementación Terneras (se aplica durante el período de recría pre-servicio)
    const mesesSuplTernerasValidos = inputs.mesesSuplTerneras.filter((m) => m <= inputs.mesesRecriaPreServicio);
    const costoSuplTerneras = mesesSuplTernerasValidos.length * inputs.costoSuplTernerasMes * inputs.cantidad;

    // Suplementación Vacas Preñadas — aplica solo en los años seleccionados
    const anosSupl = Math.min(inputs.anosSuplementacion ?? inputs.anosVidaUtil, inputs.anosVidaUtil);
    const costoSuplVacasAnual = inputs.mesesSuplVacas.length * inputs.costoSuplVacasMes * inputs.cantidad;
    const costoSuplVacasTotal = costoSuplVacasAnual * anosSupl;

    // Terneros (necesario antes del creep calc)
    const ternerosAnualesCalc = inputs.cantidad * (inputs.pctDestete / 100);

    // Creep Feeding terneros — costo adicional sobre los terneros que nacen
    const costoKreepAnual = inputs.kreepOn
      ? ternerosAnualesCalc * inputs.kreepMeses * (inputs.kreepCostoMes ?? 8000)
      : 0;
    const costoKreepTotal = costoKreepAnual * inputs.anosVidaUtil;
    // Peso extra por creep (agrega kg al peso de destete en el cálculo de ingreso)
    const pesoTerneroConKreep = inputs.kreepOn
      ? inputs.pesoTerneroDestetado + inputs.kreepKgExtra
      : inputs.pesoTerneroDestetado;

    const costoTotalProyecto = inversionInicial + costoRecriaPreServicio + costoPastoreoVida + costoIatfTotal + costoTorosTotal + costoSuplTerneras + costoSuplVacasTotal + costoKreepTotal;
    const costoRetencionAnual = costoTotalProyecto / inputs.anosVidaUtil;
    const costoTotalPorVientre = costoTotalProyecto / inputs.cantidad;

    const ternerosAnuales = ternerosAnualesCalc;
    const ingresoBrutoAnual = ternerosAnuales * pesoTerneroConKreep * inputs.precioTerneroKg;
    const comisionVentaPctV = gastos.comisionVentaOn ? gastos.comisionVenta / 100 : 0;
    const fleteVentaV = gastos.fleteVentaOn ? gastos.kmVenta * gastos.precioKmVenta : 0;
    const gastoComisionVentaAnual = ingresoBrutoAnual * comisionVentaPctV;
    const ingresoNetoAnual = ingresoBrutoAnual - fleteVentaV - gastoComisionVentaAnual;
    const ingresoNetoVidaUtil = ingresoNetoAnual * inputs.anosVidaUtil;

    const ingresoBrutoDescarte = inputs.cantidad * inputs.pesoVacaDescarte * inputs.precioDescarteSalidaKg;
    const gastoComisionDescarte = ingresoBrutoDescarte * comisionVentaPctV;
    const recuperoDescarte = ingresoBrutoDescarte - fleteVentaV - gastoComisionDescarte;

    const ingresoTotalProyecto = ingresoNetoVidaUtil + recuperoDescarte;
    const margenNeto = ingresoTotalProyecto - costoTotalProyecto;
    const margenPorVientrePorAno = inputs.cantidad > 0 && inputs.anosVidaUtil > 0
      ? margenNeto / inputs.cantidad / inputs.anosVidaUtil : 0;
    const roiPct = costoTotalProyecto > 0 ? (margenNeto / costoTotalProyecto) * 100 : 0;

    const precioCompraRef =
      tipoCompra === "terneras"
        ? inputs.precioKgCompra
        : inputs.pesoCompra > 0 ? inputs.precioBulto / inputs.pesoCompra : 0;

    // ════════════════════════════════════════════════════════════════════════
    // PILAR 3A — Flujos en MONEDA CONSTANTE (sin inflación nominal compuesta)
    // Razón: capitalizar inflación en pesos a 6 años da números irreales.
    // Trabajamos con precios relativos de HOY ($/kg novillo, $/kg ternero).
    // ════════════════════════════════════════════════════════════════════════
    // Flujo año 0: inversión inicial + recría pre-servicio + supl terneras
    const flujo0 = -(inversionInicial + costoRecriaPreServicio + costoSuplTerneras);
    // Flujos años 1..N: ingreso neto − costos operativos del año
    const costoPastoreoAnual = inmagVientres * precioNovilloInmag * 12 * inputs.cantidad;
    const costoIatfAnual     = inputs.kgIatf * precioNovilloInmag * inputs.cantidad;
    const costoTorosAnualFl  = inputs.kgToros * precioNovilloInmag * inputs.cantidad;
    const flujos = [flujo0];
    for (let t = 1; t <= inputs.anosVidaUtil; t++) {
      const suplExtra  = t <= anosSupl ? costoSuplVacasAnual : 0;
      const kreepExtra = inputs.kreepOn ? costoKreepAnual : 0;
      const flujoAnual = ingresoNetoAnual - costoPastoreoAnual - costoIatfAnual - costoTorosAnualFl - kreepExtra - suplExtra;
      flujos.push(t === inputs.anosVidaUtil ? flujoAnual + recuperoDescarte : flujoAnual);
    }

    // ════════════════════════════════════════════════════════════════════════
    // PILAR 3B — VAN (Valor Actual Neto) con tasa de descuento configurable
    // VAN > 0 → el proyecto supera el costo de oportunidad del capital.
    // ════════════════════════════════════════════════════════════════════════
    const r   = tasaDescuento / 100;
    const van = flujos.reduce((acc, f, t) => acc + f / Math.pow(1 + r, t), 0);

    // TIR aproximada por bisección
    let tir = null;
    { let lo = -0.99, hi = 10, mid = 0;
      const vanFn = (rate) => flujos.reduce((a, f, t) => a + f / Math.pow(1 + rate, t), 0);
      if (vanFn(lo) * vanFn(hi) < 0) {
        for (let i = 0; i < 40; i++) { mid = (lo + hi) / 2; if (Math.abs(vanFn(mid)) < 1) break; vanFn(mid)*vanFn(lo) < 0 ? (hi=mid) : (lo=mid); }
        tir = mid * 100;
      }
    }

    // Payback descontado
    let payback = null;
    { let acum = flujos[0];
      for (let t = 1; t <= inputs.anosVidaUtil && payback === null; t++) {
        acum += flujos[t] / Math.pow(1 + r, t);
        if (acum >= 0) payback = t;
      }
    }

    // Conversores a moneda constante
    const toUSD   = p => p / dolar;
    const toKgNov = p => p / precioNovilloInmag;

    return {
      inversionInicial, costoRecriaPreServicio, costoPastoreoVida,
      costoIatfTotal, costoTorosAnual, costoTorosTotal,
      costoSuplTerneras, costoSuplVacasAnual, costoSuplVacasTotal,
      costoKreepAnual, costoKreepTotal, pesoTerneroConKreep,
      anosSupl, costoTotalProyecto,
      costoRetencionAnual, costoTotalPorVientre,
      ternerosAnuales, ingresoBrutoAnual, ingresoNetoAnual, ingresoNetoVidaUtil,
      recuperoDescarte, ingresoTotalProyecto, margenNeto, margenPorVientrePorAno,
      roiPct, precioCompraRef,
      // Nuevos: moneda constante + VAN
      flujos, van, tir, payback, toUSD, toKgNov,
    };
  }, [inputs, tipoCompra, inmagVientres, precioNovilloInmag, dolar, tasaDescuento, gastos]);

  const margenPositivo = calc.margenNeto >= 0;

  return (
    <div className="space-y-5 section-enter">
      {/* Tipo de compra */}
      <div>
        <SectionTitle icon="🐮" color="text-slate-600">Tipo de Compra</SectionTitle>
        <div className="inline-flex rounded-xl border border-slate-200 p-1 bg-slate-50 gap-1">
          {[{ id: "terneras", label: "Terneras", icon: "🐮" }, { id: "vacas", label: "Vacas Preñadas", icon: "🐄" }].map((t) => (
            <button key={t.id} onClick={() => setTipoCompra(t.id)}
              className={`px-4 py-2 rounded-lg text-sm font-semibold transition-all flex items-center gap-2
                ${tipoCompra === t.id ? "bg-white shadow text-emerald-700 border border-emerald-200" : "text-slate-400 hover:text-slate-600"}`}>
              <span>{t.icon}</span> {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Parámetros */}
      <div>
        <SectionTitle icon="📋" color="text-slate-600">Parámetros de Compra y Recría</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
          <Field label="Cantidad de cabezas" value={inputs.cantidad} onChange={set("cantidad")} unit="cab" />
          <Field label="Peso de compra" value={inputs.pesoCompra} onChange={set("pesoCompra")} unit="kg"
            sliderMax={tipoCompra === "vacas" ? 600 : 400}
            hint={tipoCompra === "vacas" ? "Ref. para inflación" : ""} />
          {tipoCompra === "terneras"
            ? <Field label="Precio por kg" value={inputs.precioKgCompra} onChange={set("precioKgCompra")} unit="$/kg" step={50} sliderMax={10000} />
            : <Field label="Precio al bulto" value={inputs.precioBulto} onChange={set("precioBulto")} unit="$/cab" step={50000} sliderMax={4000000} hint="Precio fijo sin importar el peso" />
          }
          <Field label="Meses recría pre-servicio" value={inputs.mesesRecriaPreServicio} onChange={set("mesesRecriaPreServicio")} unit="meses"
            minVal={1} hint="Tiempo que come sin producir terneros" />
          <Field label="Años de vida útil" value={inputs.anosVidaUtil} onChange={set("anosVidaUtil")} unit="años" />
          <Field label="Costo IATF" value={inputs.kgIatf} onChange={set("kgIatf")} unit="kg INMAG"
            hint={`≈ ${fmtMoney(inputs.kgIatf * precioNovilloInmag)}/servicio/cab`} highlight />
        </div>
      </div>

      {/* MEJORA 5: Costo de Toros — visible para terneras y vacas preñadas */}
      <div className="rounded-2xl border-2 p-4 space-y-3 shadow-sm card-hover section-violet">
        <div className="flex items-center gap-2">
          <span>🐂</span>
          <p className="text-xs font-black uppercase tracking-widest text-purple-700">Costo de Toros</p>
          <span className="text-xs text-purple-500 normal-case">— costo anual por vientre en kg INMAG</span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Costo anual en kg" value={inputs.kgToros} onChange={set("kgToros")} unit="kg toros" step={0.5}
            hint={`≈ ${fmtMoney(inputs.kgToros * precioNovilloInmag)}/cab/año`} />
          <div className="space-y-2">
            <div className="rounded-lg bg-white border border-purple-200 px-3 py-2.5">
              <p className="text-xs text-purple-600 font-semibold uppercase tracking-wider">Costo toros / año</p>
              <p className="font-mono font-bold text-purple-800 text-lg">{fmtMoney(calc.costoTorosAnual)}</p>
              <p className="text-xs text-purple-400">{inputs.kgToros} kg × ${fmt(precioNovilloInmag)}/kg × {inputs.cantidad} cab</p>
            </div>
            <div className="rounded-lg bg-purple-100 border border-purple-300 px-3 py-2.5">
              <p className="text-xs text-purple-700 font-semibold uppercase tracking-wider">Costo toros total ({inputs.anosVidaUtil} años)</p>
              <p className="font-mono font-bold text-purple-900 text-xl">{fmtMoney(calc.costoTorosTotal)}</p>
            </div>
          </div>
        </div>
      </div>

      <Divider />

      {/* Suplementación — Terneras */}
      {tipoCompra === "terneras" && (
        <div className="rounded-2xl border-2 p-5 space-y-4 section-teal">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-lg bg-teal-500 flex items-center justify-center text-white text-xs font-black shrink-0">🌾</span>
            <div>
              <p className="text-xs font-black uppercase tracking-widest text-teal-700">Suplementación — Terneras</p>
              <p className="text-xs text-teal-500">Marcá los meses en que suplementás durante la recría pre-servicio ({inputs.mesesRecriaPreServicio} meses)</p>
            </div>
          </div>
          <TimelineSuplementacion
            mesesActivos={inputs.mesesSuplTerneras}
            onChange={(next) => set("mesesSuplTerneras")(next)}
            costoMensual={inputs.costoSuplTernerasMes}
            cantidad={inputs.cantidad}
          />
          <Field label="Costo suplemento / mes / cab" value={inputs.costoSuplTernerasMes}
            onChange={set("costoSuplTernerasMes")} unit="$/mes" step={500}
            hint={`Total recría: ${fmtMoney(calc.costoSuplTerneras)}`} />
        </div>
      )}

      {/* Suplementación — Vacas Preñadas */}
      {tipoCompra === "vacas" && (
        <div className="rounded-2xl border-2 p-5 space-y-4 section-teal">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-lg bg-teal-500 flex items-center justify-center text-white text-xs font-black shrink-0">🌾</span>
            <div>
              <p className="text-xs font-black uppercase tracking-widest text-teal-700">Suplementación — Vacas Preñadas</p>
              <p className="text-xs text-teal-500">Seleccioná los meses de bache forrajero y cuántos años del proyecto suplementás</p>
            </div>
          </div>

          {/* Años de suplementación */}
          <div className="rounded-xl bg-white border border-teal-200 p-3 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-black uppercase tracking-widest text-teal-700">¿Cuántos años suplementás?</p>
              <span className="text-xs font-bold bg-teal-100 text-teal-700 px-2 py-0.5 rounded-full border border-teal-300">
                {calc.anosSupl} de {inputs.anosVidaUtil} años
              </span>
            </div>
            <Field label="Años con suplementación" value={inputs.anosSuplementacion}
              onChange={(v) => set("anosSuplementacion")(Math.min(v, inputs.anosVidaUtil))}
              unit="años" sliderMax={inputs.anosVidaUtil} minVal={0}
              hint={`Los ${inputs.anosVidaUtil - calc.anosSupl} año${inputs.anosVidaUtil - calc.anosSupl !== 1 ? "s" : ""} restante${inputs.anosVidaUtil - calc.anosSupl !== 1 ? "s" : ""} no se suplementan (años buenos)`} />
          </div>

          <TimelineSuplementacion
            mesesActivos={inputs.mesesSuplVacas}
            onChange={(next) => set("mesesSuplVacas")(next)}
            costoMensual={inputs.costoSuplVacasMes}
            cantidad={inputs.cantidad}
          />
          <Field label="Costo suplemento / mes / cab" value={inputs.costoSuplVacasMes}
            onChange={set("costoSuplVacasMes")} unit="$/mes" step={500}
            hint={`Anual: ${fmtMoney(calc.costoSuplVacasAnual)} · Total ${calc.anosSupl} años: ${fmtMoney(calc.costoSuplVacasTotal)}`} />
        </div>
      )}

      <Divider />

      {/* Destete y venta de terneros */}
      <div>
        <SectionTitle icon="🐣" color="text-amber-600">Producción Anual — Destete</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
          <Field label="% de destete" value={inputs.pctDestete} onChange={set("pctDestete")} unit="%" step={0.5}
            hint={`≈ ${fmt(inputs.cantidad * inputs.pctDestete / 100, 1)} terneros/año`} />
          <Field label="Peso ternero destetado" value={inputs.pesoTerneroDestetado} onChange={set("pesoTerneroDestetado")} unit="kg" />
          <Field label="Precio venta ternero" value={inputs.precioTerneroKg} onChange={set("precioTerneroKg")} unit="$/kg" step={50} />
          <div className="flex flex-col gap-1">
            <p className="text-xs font-semibold tracking-wider uppercase text-slate-500">Ingreso neto anual</p>
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2.5 flex-1 flex items-center">
              <span className="font-mono font-bold text-emerald-700 text-lg">{fmtMoney(calc.ingresoNetoAnual)}</span>
            </div>
            <p className="text-xs text-slate-400 italic">después de gastos de venta</p>
          </div>
        </div>
      </div>

      {/* Creep Feeding */}
      <div className="rounded-2xl border-2 p-5 space-y-4 section-lime">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-lg bg-lime-500 flex items-center justify-center text-white text-xs font-black shrink-0">🌽</span>
            <div>
              <p className="text-xs font-black uppercase tracking-widest text-lime-700">Creep Feeding — Terneros</p>
              <p className="text-xs text-lime-600">Suplementación a los terneros para aumentar el peso al destete</p>
            </div>
          </div>
          <ToggleSwitch on={inputs.kreepOn} onToggle={() => set("kreepOn")(!inputs.kreepOn)} label={inputs.kreepOn ? "Activo" : "Off"} />
        </div>

        {inputs.kreepOn && (
          <div className="space-y-4">
      {cols.length >= 1 && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {METRICAS.filter(m => ["kgHaAnio", "rendimientoReal", "margenAnio", "pctDestete"].includes(m.id)).map(m => {
            const serie = cols.map(c => { const v = m.get(c.data); return (v == null || isNaN(v)) ? null : v; });
            const vals = serie.filter(v => v != null);
            const last = vals.length ? vals[vals.length - 1] : null, first = vals.length ? vals[0] : null;
            const trend = (vals.length >= 2 && first !== 0) ? (last - first) / Math.abs(first) * 100 : null;
            const bueno = trend == null ? null : (m.invert ? trend < 0 : trend >= 0);
            const neg = m.id === "rendimientoReal" && typeof last === "number" && last < 0;
            return (
              <div key={m.id} className="rounded-2xl p-3" style={{ background: "#fff", border: "1px solid #E6EBE5" }}>
                <p className="text-[11px] font-bold" style={{ color: "#66767B" }}>{m.label} <span style={{ color: "#A9B6B9" }}>{m.unit}</span></p>
                <p className="text-lg font-black leading-tight" style={{ fontFamily: DISPLAY, color: neg ? "#D64545" : "#163049" }}>{m.fmt(last)}</p>
                <div className="my-1.5"><Sparkline series={serie} color={neg ? "#D64545" : "#2F9D4E"} /></div>
                {trend != null ? (
                  <p className="text-[10px] font-bold" style={{ color: bueno ? "#2F9D4E" : "#D64545" }}>{trend >= 0 ? "▲" : "▼"} {Math.abs(Math.round(trend))}% total</p>
                ) : (
                  <p className="text-[10px] font-bold" style={{ color: "#A9B6B9" }}>1 solo dato</p>
                )}
              </div>
            );
          })}
        </div>
      )}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field label="Meses de creep" value={inputs.kreepMeses}
                onChange={set("kreepMeses")} unit="meses" sliderMax={6} minVal={1}
                hint="Meses antes del destete" />
              <Field label="Costo / ternero / mes" value={inputs.kreepCostoMes}
                onChange={set("kreepCostoMes")} unit="$/mes" step={500}
                hint={`Total anual: ${fmtMoney(calc.costoKreepAnual)}`} />
              <Field label="Kg extra al destete" value={inputs.kreepKgExtra}
                onChange={set("kreepKgExtra")} unit="kg" sliderMax={40} minVal={1}
                hint={`Peso con creep: ${fmt(calc.pesoTerneroConKreep)} kg`} highlight />
            </div>

            {/* Resumen creep */}
            <div className="rounded-xl bg-white border border-lime-200 p-3 grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <p className="text-xs text-lime-600 font-semibold uppercase tracking-wider">Terneros / año</p>
                <p className="font-mono font-bold text-lime-800 text-lg">{fmt(calc.ternerosAnuales, 1)} cab</p>
                <p className="text-xs text-lime-400">{inputs.pctDestete}% de {inputs.cantidad} vientres</p>
              </div>
              <div>
                <p className="text-xs text-lime-600 font-semibold uppercase tracking-wider">Costo creep / año</p>
                <p className="font-mono font-bold text-lime-800 text-lg">{fmtMoney(calc.costoKreepAnual)}</p>
                <p className="text-xs text-lime-400">{fmt(calc.ternerosAnuales, 1)} tern × {inputs.kreepMeses} m × ${fmt(inputs.kreepCostoMes)}/m</p>
              </div>
              <div>
                <p className="text-xs text-lime-600 font-semibold uppercase tracking-wider">Costo total ({inputs.anosVidaUtil} años)</p>
                <p className="font-mono font-bold text-lime-900 text-xl">{fmtMoney(calc.costoKreepTotal)}</p>
                <p className="text-xs text-emerald-600 font-semibold">+{fmt(inputs.kreepKgExtra)} kg → +{fmtMoney(calc.ternerosAnuales * inputs.kreepKgExtra * inputs.precioTerneroKg)} ingreso/año</p>
              </div>
            </div>
          </div>
        )}
      </div>

      <Divider />

      {/* Recupero por descarte */}
      <div>
        <SectionTitle icon="🔄" color="text-orange-600">Recupero — Venta de Descarte (Fin Vida Útil)</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
          <Field label="Peso vaca al descarte" value={inputs.pesoVacaDescarte} onChange={set("pesoVacaDescarte")} unit="kg" sliderMax={600} />
          <Field label="Precio venta descarte" value={inputs.precioDescarteSalidaKg} onChange={set("precioDescarteSalidaKg")} unit="$/kg" step={50} sliderMax={6000} />
          <div className="flex flex-col gap-1">
            <p className="text-xs font-semibold tracking-wider uppercase text-slate-500">Recupero neto total</p>
            <div className="rounded-lg bg-orange-50 border border-orange-200 px-3 py-2.5 flex-1 flex items-center">
              <span className="font-mono font-bold text-orange-700 text-lg">{fmtMoney(calc.recuperoDescarte)}</span>
            </div>
            <p className="text-xs text-slate-400 italic">al cabo de {inputs.anosVidaUtil} años</p>
          </div>
        </div>
      </div>

      <Divider />

      {/* Costos */}
      <SectionTitle icon="📊" color="text-emerald-600">Desglose de Costos del Proyecto</SectionTitle>
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
        <KpiCard label="Inversión Inicial" value={fmtMoney(calc.inversionInicial)}
          sub={tipoCompra === "terneras" ? `${inputs.cantidad} cab × ${fmt(inputs.pesoCompra)} kg × $${fmt(inputs.precioKgCompra)}/kg` : `${inputs.cantidad} cab × $${fmt(inputs.precioBulto)}/cab`}
          bg="bg-emerald-50" border="border-emerald-200" color="text-emerald-700" />
        <KpiCard label="Recría Pre-Servicio" value={fmtMoney(calc.costoRecriaPreServicio)}
          sub={`INMAG ${fmt(inmagVientres)} kg × ${inputs.mesesRecriaPreServicio} m × ${inputs.cantidad} cab`} />
        <KpiCard label="Pastoreo Vida Útil" value={fmtMoney(calc.costoPastoreoVida)}
          sub={`INMAG ${fmt(inmagVientres)} kg × ${inputs.anosVidaUtil * 12} m × ${inputs.cantidad} cab`} />
        <KpiCard label="IATF Total" value={fmtMoney(calc.costoIatfTotal)}
          sub={`${inputs.kgIatf} kg × ${inputs.anosVidaUtil} años × ${inputs.cantidad} cab`}
          bg="bg-violet-50" border="border-violet-200" color="text-violet-700" />
      </div>
      {/* MEJORA 5: mostrar costo de toros en el desglose */}
      <div className="rounded-xl border border-purple-200 bg-purple-50 px-4 py-3 flex justify-between items-center">
        <div>
          <p className="text-xs font-black uppercase tracking-widest text-purple-600">🐂 Toros — Costo Total</p>
          <p className="text-xs text-purple-400">{inputs.kgToros} kg × ${fmt(precioNovilloInmag)}/kg × {inputs.anosVidaUtil} años × {inputs.cantidad} cab</p>
        </div>
        <span className="font-mono font-bold text-purple-800 text-xl">{fmtMoney(calc.costoTorosTotal)}</span>

        {/* KPI Suplemento */}
        {tipoCompra === "terneras" && calc.costoSuplTerneras > 0 && (
          <KpiCard label="Suplemento Terneras" value={fmtMoney(calc.costoSuplTerneras)}
            sub={`${inputs.mesesSuplTerneras.length} meses × $${fmt(inputs.costoSuplTernerasMes)}/mes × ${inputs.cantidad} cab`} />
        )}
        {tipoCompra === "vacas" && calc.costoSuplVacasTotal > 0 && (
          <KpiCard label="Suplemento Vacas" value={fmtMoney(calc.costoSuplVacasTotal)}
            sub={`${inputs.mesesSuplVacas.length} m × $${fmt(inputs.costoSuplVacasMes)}/mes × ${inputs.cantidad} cab × ${inputs.anosVidaUtil} años`} />
        )}
      </div>

      {/* Costo total */}
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <p className="text-xs tracking-widest uppercase text-slate-400 mb-1">Costo Total del Proyecto</p>
          <p className="text-2xl font-mono font-bold text-slate-800">{fmtMoney(calc.costoTotalProyecto)}</p>
        </div>
        <div className="border-l border-slate-200 pl-4">
          <p className="text-xs tracking-widest uppercase text-slate-400 mb-1">Costo Retención Anual</p>
          <p className="text-2xl font-mono font-bold text-slate-700">{fmtMoney(calc.costoRetencionAnual)}</p>
          <p className="text-xs text-slate-400 mt-0.5">amortizado</p>
        </div>
        <div className="border-l border-slate-200 pl-4">
          <p className="text-xs tracking-widest uppercase text-slate-400 mb-1">Costo Total / Vientre</p>
          <p className="text-2xl font-mono font-bold text-slate-700">{fmtMoney(calc.costoTotalPorVientre)}</p>
          <p className="text-xs text-slate-400 mt-0.5">en {inputs.anosVidaUtil} años</p>
        </div>
      </div>

      {/* Rentabilidad */}
      <SectionTitle icon="💰" color="text-emerald-600">Rentabilidad del Proyecto de Cría</SectionTitle>
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 space-y-1.5">
        <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-2">Estado de Resultados (vida útil completa)</p>
        {[
          { label: `Ingreso terneros (${inputs.anosVidaUtil} años)`, value: calc.ingresoNetoVidaUtil, plus: true },
          { label: "Recupero venta descarte", value: calc.recuperoDescarte, plus: true },
          ...(tipoCompra === "terneras" && calc.costoSuplTerneras > 0
            ? [{ label: "Suplemento terneras (recría)", value: -calc.costoSuplTerneras, plus: false }]
            : []),
          ...(tipoCompra === "vacas" && calc.costoSuplVacasTotal > 0
            ? [{ label: `Suplemento vacas (${inputs.anosVidaUtil} años)`, value: -calc.costoSuplVacasTotal, plus: false }]
            : []),
          { label: "Costo total del proyecto", value: -calc.costoTotalProyecto, plus: false },
        ].map((row, i, arr) => (
          <div key={i} className={`flex justify-between text-sm ${i === arr.length - 1 ? "border-t border-slate-200 pt-2" : ""}`}>
            <span className={i === 2 ? "text-slate-600 font-semibold" : "text-slate-500"}>
              {row.plus ? "+" : "−"} {row.label}
            </span>
            <span className={`font-mono font-semibold ${row.value >= 0 ? "text-slate-700" : "text-red-500"}`}>
              {fmtMoney(Math.abs(row.value))}
            </span>
          </div>
        ))}
        <div className="mt-3 rounded-2xl px-5 py-4 flex items-center justify-between gap-4 relative overflow-hidden"
          style={{ background: margenPositivo ? "linear-gradient(150deg,#163D44,#0F2E34)" : "linear-gradient(150deg,#7f1d1d,#450a0a)" }}>
          <div className="absolute rounded-full" style={{ top:-30, right:-20, width:150, height:150, background: margenPositivo ? "rgba(70,194,102,.15)" : "rgba(248,113,113,.15)" }} />
          <div className="relative">
            <p className="text-[11px] font-extrabold tracking-widest uppercase" style={{ color: margenPositivo ? "#9FC4C2" : "#f4b4b4", margin:0 }}>= Margen Neto Total</p>
            <p className="text-xs" style={{ color:"rgba(255,255,255,.6)", margin:"2px 0 0" }}>{fmt(inputs.cantidad)} vientres · {inputs.anosVidaUtil} años</p>
          </div>
          <span className="relative text-white text-3xl font-black" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif" }}>{fmtMoney(calc.margenNeto)}</span>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <KpiCard label="Margen / vientre / año" value={fmtMoney(calc.margenPorVientrePorAno)}
          sub="promedio anual por animal"
          color={margenPositivo ? "text-emerald-600" : "text-red-500"}
          bg={margenPositivo ? "bg-emerald-50" : "bg-red-50"}
          border={margenPositivo ? "border-emerald-200" : "border-red-200"} />
        <KpiCard label="ROI del proyecto" value={fmtPct(calc.roiPct, 1)}
          sub={`sobre inversión total de ${fmtMoney(calc.costoTotalProyecto)}`}
          color={calc.roiPct >= 0 ? "text-emerald-600" : "text-red-500"} />
        <KpiCard label="Terneros / año" value={`${fmt(calc.ternerosAnuales, 1)} cab`}
          sub={`${inputs.pctDestete}% de ${inputs.cantidad} vientres`} />
      </div>

      {inflacionMensual > 0 && (
        <InflationIndicator precioCompra={calc.precioCompraRef} precioVenta={inputs.precioTerneroKg}
          inflacionMensual={inflacionMensual} meses={inputs.anosVidaUtil * 12} label="Vientres (vida útil completa)" />
      )}

      {/* ── PILAR 3: VAN + Moneda Constante ────────────────────────── */}
      <div className={`rounded-2xl border-2 p-5 space-y-4 ${calc.van >= 0 ? "bg-emerald-50 border-emerald-300" : "bg-red-50 border-red-300"}`}>
        <div className="flex items-center justify-between flex-wrap gap-2">
          <p className="text-xs font-black uppercase tracking-widest text-slate-600">
            📊 VAN — Valor Actual Neto (tasa {tasaDescuento}% anual)
          </p>
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-500">Tasa descuento:</span>
            <input type="number" min="0" max="50" step="0.5"
              value={tasaDescuento}
              onChange={e => setGlobal({ tasaDescuento: parseFloat(e.target.value) || 0 })}
              className="w-16 text-center font-mono font-bold text-sm bg-white border border-slate-200 rounded-lg px-2 py-1 focus:outline-none focus:border-blue-400"/>
            <span className="text-xs text-slate-500">% a.</span>
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className={`rounded-xl border-2 p-3 text-center ${calc.van >= 0 ? "bg-emerald-100 border-emerald-300" : "bg-red-100 border-red-300"}`}>
            <p className="text-xs text-slate-500 font-semibold">VAN (pesos)</p>
            <p className={`font-black text-lg ${calc.van >= 0 ? "text-emerald-800" : "text-red-700"}`}>{fmtMoney(calc.van)}</p>
            <p className="text-xs text-slate-400">{calc.van >= 0 ? "✅ Rentable" : "❌ No rentable"}</p>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3 text-center">
            <p className="text-xs text-slate-500 font-semibold">VAN (USD)</p>
            <p className="font-black text-lg text-blue-800">U$S {fmt(Math.round(calc.toUSD(calc.van)))}</p>
            <p className="text-xs text-slate-400">@ ${fmt(dolar)}/USD</p>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3 text-center">
            <p className="text-xs text-slate-500 font-semibold">TIR</p>
            <p className={`font-black text-lg ${calc.tir != null && calc.tir >= tasaDescuento ? "text-emerald-700" : "text-slate-600"}`}>
              {calc.tir != null ? `${calc.tir.toFixed(1)}%` : "n/c"}
            </p>
            <p className="text-xs text-slate-400">tasa interna de retorno</p>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3 text-center">
            <p className="text-xs text-slate-500 font-semibold">Payback</p>
            <p className="font-black text-lg text-slate-700">
              {calc.payback != null ? `${calc.payback} año${calc.payback !== 1 ? "s" : ""}` : `>${inputs.anosVidaUtil}a`}
            </p>
            <p className="text-xs text-slate-400">recupero descontado</p>
          </div>
        </div>
        {/* Flujos anuales en moneda constante */}
        <div className="space-y-1.5">
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Flujos anuales en moneda constante (USD)</p>
          {calc.flujos.map((f, t) => {
            const usd = calc.toUSD(f);
            const max = Math.max(...calc.flujos.map(x => Math.abs(calc.toUSD(x))));
            const pct = max > 0 ? Math.abs(usd) / max * 100 : 0;
            return (
              <div key={t} className="flex items-center gap-2">
                <span className="text-xs text-slate-400 w-10 shrink-0 font-mono">Año {t}</span>
                <div className="flex-1 h-5 bg-slate-100 rounded-lg overflow-hidden flex items-center">
                  <div className={`h-full rounded-lg ${usd >= 0 ? "bg-emerald-400" : "bg-red-400"}`}
                    style={{width: `${pct}%`, minWidth: 4}} />
                </div>
                <span className={`text-xs font-black w-28 text-right ${usd >= 0 ? "text-emerald-700" : "text-red-600"}`}>
                  {usd >= 0 ? "+" : "−"}U$S {Math.abs(Math.round(usd)).toLocaleString("es-AR")}
                </span>
              </div>
            );
          })}
        </div>
        <p className="text-xs text-slate-400 italic">Los flujos están en moneda constante (sin inflación nominal). Base: precios actuales de novillo INMAG y ternero.</p>
      </div>

      {/* ── Gráficos Vientres ───────────────────────────────────── */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <GraficoCostos
          titulo="Distribución de Costos"
          data={[
            { name: "Inversión inicial",   value: calc.inversionInicial },
            { name: "Recría pre-servicio", value: calc.costoRecriaPreServicio },
            { name: "Pastoreo vida útil",  value: calc.costoPastoreoVida },
            { name: "IATF",                value: calc.costoIatfTotal },
            { name: "Toros",               value: calc.costoTorosTotal },
            { name: "Suplemento",          value: tipoCompra === "terneras" ? calc.costoSuplTerneras : calc.costoSuplVacasTotal },
          ]}
        />
        <GraficoBarras
          titulo="Inversión vs Ingreso"
          data={[
            { name: "Costo",   inversion: calc.costoTotalProyecto },
            { name: "Ingreso", ingreso: calc.ingresoTotalProyecto },
            { name: "Margen",  margen: Math.max(0, calc.margenNeto) },
          ]}
        />
      </div>

            {/* Botón descarte */}
      <div className="pt-1">
        <div className="rounded-2xl border-2 border-dashed border-orange-300 p-5 flex flex-col sm:flex-row items-center justify-between gap-4 section-amber">
          <div>
            <p className="font-bold text-orange-800 text-sm">🔄 Simular descarte a engorde</p>
            <p className="text-xs text-orange-600 mt-0.5">Pasá la vaca de descarte ({fmt(inputs.pesoVacaDescarte)} kg, {inputs.cantidad} cab) al Comparador.</p>
          </div>
          <button onClick={() => onDescarte({ pesoIngreso: inputs.pesoVacaDescarte, cantidad: inputs.cantidad })}
            className="shrink-0 bg-orange-500 hover:bg-orange-600 text-white font-black text-sm px-5 py-3 rounded-xl transition-all shadow-md flex items-center gap-2">
            Pasar descarte a Engorde →
          </button>
        </div>
      </div>

      {/* Plan de pago diferido — sobre la inversión inicial (compra de vientres) */}
      <PlanPago montoTotal={calc.inversionInicial} inflacionMensual={inflacionMensual} color="violet" />

      {/* Asesor IA — Proyecto Vientres */}
      <AsesorIA
        color="emerald"
        titulo="Análisis del proyecto de vientres"
        placeholder="Ej: ¿Es rentable este proyecto? ¿Cuánto tarda en recuperar la inversión? ¿Qué riesgos hay?"
        contexto={[
          `Proyecto Vientres — ${inputs.cantidad} cab | ${inputs.anosVidaUtil} años`,
          `Inversión inicial: ${fmtMoney(calc.inversionInicial)}`,
          `Precio compra: $${inputs.precioCompraKg}/kg | Peso entrada: ${inputs.pesoEntradaKg} kg`,
          `Ingreso total proyectado: ${fmtMoney(calc.ingresoTotalProyecto)}`,
          `Costo total: ${fmtMoney(calc.costoTotalProyecto)}`,
          `Margen neto: ${fmtMoney(calc.margenNeto)}`,
          `TIR estimada: ${calc.tir ? calc.tir.toFixed(1) + "%" : "n/d"}`,
          `ROI: ${calc.roiPct ? calc.roiPct.toFixed(1) + "%" : "n/d"}`,
          `Payback: ${calc.payback ? calc.payback + " años" : "n/d"}`,
          `Margen por vientre/año: ${fmtMoney(calc.margenPorVientrePorAno)}`,
        ].join("\n")}
      />

      {/* Guardar simulación */}
      <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
        <BotonExportarPDF color="violet"
          titulo={`Proyecto Vientres — ${fmt(inputs.cantidad)} cab × ${fmt(inputs.anosVidaUtil)} años`}
          subtitulo={`Inversión de ${fmtMoney(calc.inversionInicial)} · ${tipoCompra === "vacas" ? "Vacas preñadas" : "Terneras"}`}
          secciones={[
            { grupo: "Datos del proyecto" },
            { label: "Cantidad de vientres", value: `${fmt(inputs.cantidad)} cab` },
            { label: "Tipo de compra", value: tipoCompra === "vacas" ? "Vacas preñadas" : "Terneras" },
            { label: "Años de vida útil", value: `${fmt(inputs.anosVidaUtil)} años` },
            { label: "Peso entrada", value: `${fmt(inputs.pesoEntradaKg)} kg` },
            { label: "Precio compra", value: `$${fmt(inputs.precioCompraKg)}/kg` },
            { label: "% Preñez", value: `${fmt(inputs.pctPreniez)}%` },
            { label: "% Destete", value: `${fmt(inputs.pctDestete)}%` },

            { grupo: "Inversión y costos" },
            { label: "Inversión inicial (compra)", value: fmtMoney(calc.inversionInicial), destacado: true, color: "#6d28d9" },
            { label: "Costo recría pre-servicio", value: fmtMoney(calc.costoRecriaPreServicio) },
            { label: "Costo pastoreo (vida útil)", value: fmtMoney(calc.costoPastoreoVida) },
            { label: "Costo IATF total", value: fmtMoney(calc.costoIatfTotal) },
            { label: "Costo toros total", value: fmtMoney(calc.costoTorosTotal) },
            { label: "Costo suplementación", value: fmtMoney(calc.costoSuplVacasTotal + calc.costoSuplTerneras) },
            { label: "Costo total proyecto", value: fmtMoney(calc.costoTotalProyecto), destacado: true, color: "#dc2626" },
            { label: "Costo por vientre", value: fmtMoney(calc.costoTotalPorVientre) },

            { grupo: "Ingresos" },
            { label: "Terneros/año", value: `${fmt(calc.ternerosAnuales)} cab` },
            { label: "Ingreso bruto anual", value: fmtMoney(calc.ingresoBrutoAnual) },
            { label: "Ingreso neto anual", value: fmtMoney(calc.ingresoNetoAnual) },
            { label: "Recupero por descarte", value: fmtMoney(calc.recuperoDescarte) },
            { label: "Ingreso total proyecto", value: fmtMoney(calc.ingresoTotalProyecto), destacado: true, color: "#065f46" },

            { grupo: "Rentabilidad" },
            { label: "Margen neto", value: fmtMoney(calc.margenNeto), destacado: true, color: calc.margenNeto >= 0 ? "#065f46" : "#dc2626" },
            { label: "Margen/vientre/año", value: fmtMoney(calc.margenPorVientrePorAno) },
            { label: "ROI", value: `${fmt(calc.roiPct, 1)}%` },
            { label: "TIR", value: calc.tir ? `${fmt(calc.tir, 1)}%` : "n/d" },
            { label: "VAN", value: fmtMoney(calc.van) },
            { label: "Payback", value: calc.payback ? `${calc.payback} años` : "no recupera" },
          ]}
        />
        {onAgregarAlCampo && (
          <div className="rounded-2xl border-2 border-violet-200 bg-violet-50 p-4 space-y-3 mb-2">
            <p className="text-xs font-black uppercase tracking-widest text-violet-700">🚀 Ejecutar Movimiento — Agregar vientres a Mi Campo</p>
            <p className="text-xs text-violet-600">Incorporar <span className="font-black">{inputs.cantidad} vientres</span> — elegí la categoría:</p>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => onAgregarAlCampo({ categoria:"vacas", cantidad: inputs.cantidad })}
                className="bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Cría — vacas
              </button>
              <button onClick={() => onAgregarAlCampo({ categoria:"vaquillonas", cantidad: inputs.cantidad })}
                className="bg-teal-600 hover:bg-teal-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Cría — vaquillonas
              </button>
            </div>
          </div>
        )}
        <BotonGuardarSim color="violet" onToast={onToast} onGuardar={() => onGuardar({
          tab: "vientres",
          nombre: `Vientres: ${fmt(inputs.cantidad)} vientres × ${fmt(inputs.anosVidaUtil)} años`,
          kpiLabel: "ROI",
          kpiValue: `${fmt(calc.roiPct, 1)}%`,
          params: [
            { label: "Tipo de compra", value: tipoCompra === "terneras" ? "Terneras" : "Vacas Preñadas" },
            { label: "Cantidad vientres", value: `${fmt(inputs.cantidad)} cab` },
            { label: "Peso de compra", value: `${fmt(inputs.pesoCompra)} kg` },
            { label: "Precio compra", value: tipoCompra === "terneras" ? `$${fmt(inputs.precioKgCompra)}/kg` : `$${fmt(inputs.precioBulto)}/cab (bulto)` },
            { label: "Recría pre-servicio", value: `${fmt(inputs.mesesRecriaPreServicio)} meses` },
            { label: "Años vida útil", value: `${fmt(inputs.anosVidaUtil)} años` },
            { label: "IATF", value: `${fmt(inputs.kgIatf)} kg INMAG` },
            { label: "Toros", value: `${fmt(inputs.kgToros)} kg INMAG/año` },
            { label: "% Destete", value: `${fmt(inputs.pctDestete)}%` },
            { label: "Peso ternero destetado", value: `${fmt(inputs.pesoTerneroDestetado)} kg` },
            { label: "Precio ternero", value: `$${fmt(inputs.precioTerneroKg)}/kg` },
            { label: "Peso vaca descarte", value: `${fmt(inputs.pesoVacaDescarte)} kg` },
            { label: "Precio descarte", value: `$${fmt(inputs.precioDescarteSalidaKg)}/kg` },
            { label: "INMAG Vientres", value: `${fmt(inmagVientres)} kg/mes` },
            { label: "Precio novillo INMAG", value: `$${fmt(precioNovilloInmag)}/kg` },
            { label: "Flete venta", value: gastos.fleteVentaOn ? `${fmt(gastos.kmVenta)} km × $${fmt(gastos.precioKmVenta)}/km` : "Desactivado" },
            { label: "Com. venta", value: gastos.comisionVentaOn ? `${gastos.comisionVenta}%` : "Desactivado" },
          ],
          detalle: [
            { label: "Inversión inicial", value: fmtMoney(calc.inversionInicial) },
            { label: "Costo pastoreo total", value: fmtMoney(calc.costoPastoreoVida) },
            { label: "Costo IATF total", value: fmtMoney(calc.costoIatfTotal) },
            { label: "Costo toros total", value: fmtMoney(calc.costoTorosTotal) },
            { label: "Costo suplemento", value: tipoCompra === "terneras" ? fmtMoney(calc.costoSuplTerneras) : fmtMoney(calc.costoSuplVacasTotal) },
            { label: "Costo total proyecto", value: fmtMoney(calc.costoTotalProyecto) },
            { label: "Costo / vientre", value: fmtMoney(calc.costoTotalPorVientre) },
            { label: "Terneros anuales", value: `${fmt(calc.ternerosAnuales, 1)} cab/año` },
            { label: "Ingreso neto vida útil", value: fmtMoney(calc.ingresoNetoVidaUtil) },
            { label: "Recupero descarte", value: fmtMoney(calc.recuperoDescarte) },
            { label: "Ingreso total proyecto", value: fmtMoney(calc.ingresoTotalProyecto) },
            { label: "Margen neto", value: fmtMoney(calc.margenNeto) },
            { label: "Margen/vientre/año", value: fmtMoney(calc.margenPorVientrePorAno) },
            { label: "ROI", value: `${fmt(calc.roiPct, 1)}%` },
          ],
        })} />
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB 2 — COMPARADOR INVERNADA VS FEEDLOT
// ═══════════════════════════════════════════════════════════════════════════
const MESES_NOMBRES = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];

function TimelineSuplementacion({ mesesActivos, onChange, costoMensual, cantidad }) {
  const toggle = (idx) => {
    const next = mesesActivos.includes(idx)
      ? mesesActivos.filter((m) => m !== idx)
      : [...mesesActivos, idx];
    onChange(next);
  };
  const costoTotal = mesesActivos.length * costoMensual * cantidad;
  return (
    <div className="bg-teal-50 border border-teal-200 rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <p className="text-xs font-black uppercase tracking-widest text-teal-700">🌾 Suplementación Estratégica — Marcá los meses de bache</p>
        <span className="text-xs font-bold bg-teal-100 text-teal-700 px-2 py-0.5 rounded-full border border-teal-300">{mesesActivos.length} / 12 meses</span>
      </div>
      <div className="grid grid-cols-4 sm:grid-cols-6 gap-2">
        {MESES_NOMBRES.map((nombre, i) => {
          const idx = i + 1;
          const isOn = mesesActivos.includes(idx);
          return (
            <button key={idx} onClick={() => toggle(idx)}
              className={`h-12 rounded-xl text-xs font-black border-2 transition-all select-none touch-manipulation active:scale-95 flex flex-col items-center justify-center gap-0.5
                ${isOn ? "bg-emerald-500 border-emerald-600 text-white shadow-md shadow-emerald-200" : "bg-white border-slate-200 text-slate-400 hover:border-slate-300 hover:text-slate-500"}`}>
              <span>{nombre}</span>
              {isOn && <span className="text-emerald-200 leading-none" style={{fontSize:"8px"}}>✓</span>}
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <div className="rounded-lg bg-white border border-teal-200 px-3 py-2 text-center">
          <p className="text-xs text-teal-600 font-semibold uppercase tracking-wider">Meses activos</p>
          <p className="font-mono font-bold text-teal-800 text-xl">{mesesActivos.length}</p>
          <p className="text-xs text-teal-400">{mesesActivos.sort((a,b)=>a-b).map(m=>MESES_NOMBRES[m-1]).join(", ") || "Ninguno"}</p>
        </div>
        <div className={`rounded-lg border px-3 py-2 text-center ${costoTotal > 0 ? "bg-teal-100 border-teal-300" : "bg-white border-slate-200"}`}>
          <p className="text-xs text-teal-700 font-semibold uppercase tracking-wider">Costo total suplemento</p>
          <p className="font-mono font-bold text-teal-800 text-xl">{fmtMoney(costoTotal)}</p>
          <p className="text-xs text-teal-500">{mesesActivos.length} m × ${fmt(costoMensual)} × {cantidad} cab</p>
        </div>
      </div>
    </div>
  );
}

function ComparadorInvernada({ descarteData, onGuardar, onToast, initialBase, onAgregarAlCampo }) {
  const global    = useGlobal();  // precios sincronizados con Dashboard y Vientres
  const gastos    = useGastos();
  const setGastosStore = vacaStore.getState().setGastos;
  const setGastos = setGastosStore;
  const { inmagInvernada, precioNovilloInmag, inflacionMensual } = global;

  const [base, setBase] = useState(initialBase || {
    cantidad: descarteData?.cantidad ?? 100,
    pesoIngreso: descarteData?.pesoIngreso ?? 200,
    precioCompraKg: 1800,
  });
  const [opA, setOpA] = useState({
    gpvDiaria: 0.6,
    mesesRecria: 8,
    precioVentaKg: (vacaStore.getState().global.precioNovilloInvernada ?? vacaStore.getState().global.precioNovilloInmag ?? 2100),
    mesesSuplementActivos: [],
    costoSuplementoMensual: 15000,
  });
  const [opBPesoOverride, setOpBPesoOverride] = useState(null);
  const [opB, setOpB] = useState({
    gpvDiaria: 1.2,
    diasEncierre: 90,
    costoRacionDiaria: 3000,
    costoHoteleriadiaria: 500,
    precioVentaKg: (vacaStore.getState().global.precioNovilloInmag ?? 2250),
  });

  const setB = (k) => (v) => setBase((p) => ({ ...p, [k]: v }));
  const setA = (k) => (v) => setOpA((p) => ({ ...p, [k]: v }));
  const setO = (k) => (v) => setOpB((p) => ({ ...p, [k]: v }));

  // MEJORA 2: GPV with decimal fix
  const setAGpv = (v) => setOpA((p) => ({ ...p, gpvDiaria: Math.round(v * 10) / 10 }));
  const setOGpv = (v) => setOpB((p) => ({ ...p, gpvDiaria: Math.round(v * 10) / 10 }));

  useEffect(() => {
    if (descarteData) {
      setBase((p) => ({ ...p, cantidad: descarteData.cantidad, pesoIngreso: descarteData.pesoIngreso }));
      setOpBPesoOverride(null);
    }
  }, [descarteData]);

  const calc = useMemo(() => {
    const inversionBruta = base.cantidad * base.pesoIngreso * base.precioCompraKg;
    const comisionCompraPctC = gastos.comisionCompraOn ? gastos.comisionCompra / 100 : 0;
    const fleteCompraC = gastos.fleteCompraOn ? gastos.kmCompra * gastos.precioKmCompra : 0;
    const gastoComisionCompra = inversionBruta * comisionCompraPctC;
    const inversionBase = inversionBruta + fleteCompraC + gastoComisionCompra;
    const gastosCompra = fleteCompraC + gastoComisionCompra;

    const diasPasto = opA.mesesRecria * 30;
    // MEJORA 2: decimal fix en GPV
    const gpvA = Math.round(opA.gpvDiaria * 10) / 10;
    const gpvTotalA = gpvA * diasPasto;
    const pesoSalidaA = base.pesoIngreso + gpvTotalA;
    const costoPastoreoA = inmagInvernada * precioNovilloInmag * opA.mesesRecria * base.cantidad;
    const costoKgPastoCalc = gpvTotalA * base.cantidad > 0 ? costoPastoreoA / (gpvTotalA * base.cantidad) : 0;
    const mesesSuplValidos = opA.mesesSuplementActivos.filter((m) => m <= opA.mesesRecria);
    const costoSuplementacionA = mesesSuplValidos.length * opA.costoSuplementoMensual * base.cantidad;
    const costoOperativoA = costoPastoreoA + costoSuplementacionA;
    const ingresoBrutoA = base.cantidad * pesoSalidaA * opA.precioVentaKg;
    const comisionVentaPctC = gastos.comisionVentaOn ? gastos.comisionVenta / 100 : 0;
    const fleteVentaC = gastos.fleteVentaOn ? gastos.kmVenta * gastos.precioKmVenta : 0;
    const gastoComisionVentaA = ingresoBrutoA * comisionVentaPctC;
    const gastosVentaA = fleteVentaC + gastoComisionVentaA;
    const ingresoNetoA = ingresoBrutoA - gastosVentaA;
    const margenA = ingresoNetoA - inversionBase - costoOperativoA;
    const margenPorCabA = margenA / base.cantidad;

    const pesoIngresoB = opBPesoOverride !== null ? opBPesoOverride : pesoSalidaA;
    // MEJORA 2: decimal fix en GPV feedlot
    const gpvB = Math.round(opB.gpvDiaria * 10) / 10;
    const gpvTotalB = gpvB * opB.diasEncierre;
    const pesoSalidaB = pesoIngresoB + gpvTotalB;
    const costoTotalDiario = opB.costoRacionDiaria + opB.costoHoteleriadiaria;
    const costoRacionPorAnimal = opB.costoRacionDiaria * opB.diasEncierre;
    const costoHoteleriaPorAnimal = opB.costoHoteleriadiaria * opB.diasEncierre;
    const costoOperativoB = costoTotalDiario * opB.diasEncierre * base.cantidad;
    const ingresoBrutoB = base.cantidad * pesoSalidaB * opB.precioVentaKg;
    const gastoComisionVentaB = ingresoBrutoB * comisionVentaPctC;
    const gastosVentaB = fleteVentaC + gastoComisionVentaB;
    const ingresoNetoB = ingresoBrutoB - gastosVentaB;
    const inversionB = ingresoNetoA;
    const margenB = ingresoNetoB - inversionB - costoOperativoB;
    const margenPorCabB = margenB / base.cantidad;
    const costoKgGanadoB = gpvB > 0 ? opB.costoRacionDiaria / gpvB : 0;
    const margenPorKgB = opB.precioVentaKg - costoKgGanadoB;
    const ganadorA = margenA >= margenB;

    // ── MEJORA 4: Relación Compra-Venta — indicador clave de invernada
    // RC/V = precio venta gordo / precio compra ternero
    // Umbral: >1.6 excelente, >1.3 bueno, <1.0 peligroso
    const relacionCV_A = base.precioCompraKg > 0 ? opA.precioVentaKg / base.precioCompraKg : 0;
    const relacionCV_B = base.precioCompraKg > 0 ? opB.precioVentaKg / base.precioCompraKg : 0;

    return {
      inversionBruta, inversionBase, gastosCompra,
      relacionCV_A, relacionCV_B,
      a: { gpvTotal: gpvTotalA, pesoSalida: pesoSalidaA, costoKgPasto: costoKgPastoCalc,
           costoPastoreo: costoPastoreoA, mesesSuplActivos: mesesSuplValidos.length,
           costoSuplementacion: costoSuplementacionA, costoOperativo: costoOperativoA,
           ingresoBruto: ingresoBrutoA, gastosVenta: gastosVentaA, ingresoNeto: ingresoNetoA,
           margen: margenA, margenPorCab: margenPorCabA },
      b: { pesoIngreso: pesoIngresoB, gpvTotal: gpvTotalB, pesoSalida: pesoSalidaB,
           costoRacionPorAnimal, costoHoteleriaPorAnimal, costoOperativo: costoOperativoB,
           inversionB, ingresoBruto: ingresoBrutoB, gastosVenta: gastosVentaB, ingresoNeto: ingresoNetoB,
           margen: margenB, margenPorCab: margenPorCabB, costoKgGanado: costoKgGanadoB, margenPorKg: margenPorKgB,
           margenProduccion: (opB.precioVentaKg - costoKgGanadoB) * gpvTotalB * base.cantidad,
           margenDiferencial: (opB.precioVentaKg - base.precioCompraKg) * pesoIngresoB * base.cantidad,
           precioIndiferencia: pesoSalidaB > 0 ? (inversionB + costoOperativoB + gastosVentaB) / (base.cantidad * pesoSalidaB) : 0,
      },
      ganadorA,
    };
  }, [base, gastos, opA, opB, opBPesoOverride, inmagInvernada, precioNovilloInmag]);

  const mesesFeedlot = opB.diasEncierre / 30;

  return (
    <div className="space-y-5">
      <SectionTitle icon="📋" color="text-slate-600">Datos de Compra — Base Común</SectionTitle>
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
        <Field label="Cantidad de terneros" value={base.cantidad} onChange={setB("cantidad")} unit="cab" />
        <Field label="Peso de ingreso" value={base.pesoIngreso} onChange={setB("pesoIngreso")} unit="kg" sliderMax={400} />
        <Field label="Precio de compra" value={base.precioCompraKg} onChange={setB("precioCompraKg")} unit="$/kg" step={50} sliderMax={10000} />
      </div>

      <GastosComerciales gastos={gastos} setGastos={setGastos} />

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div className="rounded-lg bg-slate-100 border border-slate-200 px-4 py-2.5">
          <p className="text-xs text-slate-500 uppercase tracking-widest font-semibold">Inversión bruta</p>
          <p className="font-mono font-bold text-slate-700 text-lg">{fmtMoney(calc.inversionBruta)}</p>
        </div>
        <div className="rounded-lg bg-slate-100 border border-slate-200 px-4 py-2.5">
          <p className="text-xs text-slate-500 uppercase tracking-widest font-semibold">Gastos de compra</p>
          <p className="font-mono font-bold text-red-500 text-lg">{fmtMoney(calc.gastosCompra)}</p>
          <p className="text-xs text-slate-400">flete + comisión</p>
        </div>
        <div className="rounded-lg bg-slate-800 border border-slate-700 px-4 py-2.5">
          <p className="text-xs text-slate-400 uppercase tracking-widest font-semibold">Inversión real total</p>
          <p className="font-mono font-bold text-white text-lg">{fmtMoney(calc.inversionBase)}</p>
        </div>
      </div>

      {descarteData && (
        <div className="flex items-center gap-2 rounded-lg bg-orange-50 border border-orange-200 px-4 py-2.5">
          <span className="text-orange-500">🔄</span>
          <span className="text-xs text-orange-700 font-semibold">Datos cargados desde Descarte — podés editarlos libremente</span>
        </div>
      )}

      <Divider />

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
        {/* OPCIÓN A — INVERNADA */}
        <div className="space-y-4">
          <SectionTitle icon="🌿" color="text-green-700">Opción A — Invernada a Campo</SectionTitle>
          <div className="bg-green-600 rounded-xl p-4 text-white">
            <p className="text-xs font-black uppercase tracking-widest text-green-200 mb-2">⏱ Tiempo de recría</p>
            <div className="flex items-center gap-4">
              <div className="flex-1">
                <input type="number" min={1} max={36} value={opA.mesesRecria}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '' || v === '0') return; // don't commit empty/zero yet
                    const n = Math.max(1, Math.min(36, Number(v)));
                    setA("mesesRecria")(n);
                  }}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (!v || v < 1) setA("mesesRecria")(1);
                  }}
                  onFocus={(e) => e.target.select()}
                  className="w-full rounded-lg border-2 border-green-400 bg-green-700 text-white font-mono font-black text-3xl px-4 py-2 text-center
                    [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none focus:outline-none focus:ring-2 focus:ring-white/50" />
              </div>
              <div className="text-right">
                <p className="text-green-200 text-sm font-semibold">meses</p>
                <p className="text-white font-mono font-bold text-xl">{fmt(opA.mesesRecria * 30)} días</p>
              </div>
            </div>
          </div>

          <div className="bg-green-50 border border-green-100 rounded-xl p-4 space-y-3">
            <p className="text-xs font-black uppercase tracking-widest text-green-700">Ganancia de Peso Vivo</p>
            {/* MEJORA 2: paso 0.1 con step explícito */}
            <Field label="GPV diaria a pasto" value={opA.gpvDiaria} onChange={setAGpv} unit="kg/día" step={0.1} />
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div className="bg-white rounded-lg border border-green-200 px-3 py-2">
                <p className="text-xs text-green-600 font-semibold uppercase tracking-wider">Kg ganados</p>
                <p className="font-mono font-bold text-green-800">{fmtKg(calc.a.gpvTotal)}</p>
              </div>
              <div className="bg-emerald-100 rounded-lg border border-emerald-300 px-3 py-2 col-span-2">
                <p className="text-xs text-emerald-700 font-semibold uppercase tracking-wider">Peso de salida</p>
                <p className="font-mono font-bold text-emerald-800 text-lg">{fmtKg(calc.a.pesoSalida)}</p>
              </div>
            </div>
          </div>

          <div className="bg-amber-50 border border-amber-100 rounded-xl p-4 space-y-2">
            <p className="text-xs font-black uppercase tracking-widest text-amber-700">🌾 Costo Pastoreo (INMAG Invernada)</p>
            <p className="text-xs text-amber-600">
              {fmt(inmagInvernada)} kg/mes × ${fmt(precioNovilloInmag)}/kg × {opA.mesesRecria} m × {base.cantidad} cab
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="bg-white rounded-lg border border-amber-200 px-3 py-2">
                <p className="text-xs text-amber-600 font-semibold uppercase tracking-wider">Costo pastoreo total</p>
                <p className="font-mono font-bold text-amber-800">{fmtMoney(calc.a.costoPastoreo)}</p>
              </div>
              <div className="bg-amber-100 rounded-lg border border-amber-300 px-3 py-2">
                <p className="text-xs text-amber-700 font-semibold uppercase tracking-wider">Costo / kg producido</p>
                <p className="font-mono font-bold text-amber-800 text-xl">{fmtMoney(calc.a.costoKgPasto, 0)}<span className="text-sm font-normal">/kg</span></p>
              </div>
            </div>
          </div>

          <TimelineSuplementacion
            mesesRecria={opA.mesesRecria}
            mesesActivos={opA.mesesSuplementActivos}
            onChange={(next) => setA("mesesSuplementActivos")(next)}
            costoMensual={opA.costoSuplementoMensual}
            cantidad={base.cantidad}
          />
          <Field label="Costo suplemento / mes / cab" value={opA.costoSuplementoMensual}
            onChange={setA("costoSuplementoMensual")} unit="$/mes" step={500} />

          <div className="rounded-lg bg-green-50 border border-green-200 px-4 py-3 flex justify-between items-center">
            <span className="text-xs font-black uppercase tracking-widest text-green-700">Costo Operativo Total A</span>
            <span className="font-mono font-bold text-green-800 text-xl">{fmtMoney(calc.a.costoOperativo)}</span>
          </div>
          <Field label="Precio de venta estimado" value={opA.precioVentaKg} onChange={setA("precioVentaKg")} unit="$/kg" step={50} sliderMax={10000} />

          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-1.5">
            <p className="text-xs font-bold uppercase tracking-widest text-slate-500">Ingreso Neto Invernada</p>
            <div className="flex justify-between text-xs text-slate-500"><span>Ingreso bruto</span><span className="font-mono">{fmtMoney(calc.a.ingresoBruto)}</span></div>
            <div className="flex justify-between text-xs text-red-400"><span>− Gastos de venta</span><span className="font-mono">−{fmtMoney(calc.a.gastosVenta)}</span></div>
            <div className="flex justify-between text-sm font-bold border-t border-slate-200 pt-1.5 text-slate-800">
              <span>= Ingreso neto</span><span className="font-mono text-emerald-700">{fmtMoney(calc.a.ingresoNeto)}</span>
            </div>
          </div>

          {inflacionMensual > 0 && (
            <InflationIndicator precioCompra={base.precioCompraKg} precioVenta={opA.precioVentaKg}
              inflacionMensual={inflacionMensual} meses={opA.mesesRecria} label="Invernada" />
          )}
        </div>

        {/* OPCIÓN B — FEEDLOT */}
        <div className="space-y-4">
          <SectionTitle icon="🏭" color="text-blue-700">Opción B — Feedlot (continúa desde Invernada)</SectionTitle>
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
            <p className="text-xs font-black uppercase tracking-widest text-blue-700 mb-1">📌 Costo de Oportunidad</p>
            <p className="text-xs text-blue-600 leading-relaxed">
              No hay nueva compra. El costo de oportunidad es el <strong>ingreso neto de Invernada</strong> ({fmtMoney(calc.a.ingresoNeto)}) resignado al seguir engordando.
            </p>
          </div>

          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4 space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-xs font-black uppercase tracking-widest text-blue-700">Peso de Ingreso al Corral</p>
              {opBPesoOverride === null
                ? <span className="text-xs bg-blue-100 text-blue-600 font-bold px-2 py-0.5 rounded-full border border-blue-200">⟵ Auto (salida invernada)</span>
                : <button onClick={() => setOpBPesoOverride(null)} className="text-xs bg-orange-100 text-orange-600 font-bold px-2 py-0.5 rounded-full border border-orange-200 hover:bg-orange-200 transition-all">Restablecer automático</button>
              }
            </div>
            <div className="relative">
              <input type="number" min={0} value={calc.b.pesoIngreso}
                onChange={(e) => setOpBPesoOverride(Number(e.target.value))}
                className="w-full rounded-lg border-2 border-blue-300 bg-white text-blue-800 font-mono font-black text-2xl px-4 py-2.5 text-center
                  [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none focus:outline-none focus:ring-2 focus:ring-blue-400/50" />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm text-blue-400 font-mono">kg</span>
            </div>
            <p className="text-xs text-blue-500">Salida invernada: {fmtKg(calc.a.pesoSalida)} — editá para sobreescribir</p>
          </div>

          <div className="bg-blue-50 border border-blue-100 rounded-xl p-4 space-y-3">
            <p className="text-xs font-black uppercase tracking-widest text-blue-700">Ganancia de Peso Vivo</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* MEJORA 2: GPV feedlot con paso 0.1 */}
              <Field label="GPV diaria en corral" value={opB.gpvDiaria} onChange={setOGpv} unit="kg/día" step={0.1} sliderMax={3} />
              <Field label="Días de encierre" value={opB.diasEncierre} onChange={setO("diasEncierre")} unit="días" sliderMax={150} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div className="bg-white rounded-lg border border-blue-200 px-3 py-2">
                <p className="text-xs text-blue-600 font-semibold uppercase tracking-wider">Kg ganados</p>
                <p className="font-mono font-bold text-blue-800">{fmtKg(calc.b.gpvTotal)}</p>
              </div>
              <div className="bg-blue-100 rounded-lg border border-blue-200 px-3 py-2">
                <p className="text-xs text-blue-700 font-semibold uppercase tracking-wider">Peso de salida</p>
                <p className="font-mono font-bold text-blue-800 text-lg">{fmtKg(calc.b.pesoSalida)}</p>
              </div>
            </div>
          </div>

          <div className="bg-indigo-50 border border-indigo-100 rounded-xl p-4 space-y-3">
            <p className="text-xs font-black uppercase tracking-widest text-indigo-700">💡 Costos Operativos del Corral</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Costo ración / animal / día" value={opB.costoRacionDiaria} onChange={setO("costoRacionDiaria")} unit="$/día" step={100} highlight />
              <Field label="Costo hotelería / animal / día" value={opB.costoHoteleriadiaria} onChange={setO("costoHoteleriadiaria")} unit="$/día" step={100} />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <div className="bg-white rounded-lg border border-indigo-200 px-3 py-2.5">
                <p className="text-xs text-indigo-500 font-semibold uppercase tracking-wider leading-tight mb-1">Ración total<br/>/ animal</p>
                <p className="font-mono font-bold text-indigo-700">{fmtMoney(calc.b.costoRacionPorAnimal)}</p>
              </div>
              <div className="bg-white rounded-lg border border-indigo-200 px-3 py-2.5">
                <p className="text-xs text-indigo-500 font-semibold uppercase tracking-wider leading-tight mb-1">Hotelería total<br/>/ animal</p>
                <p className="font-mono font-bold text-indigo-700">{fmtMoney(calc.b.costoHoteleriaPorAnimal)}</p>
              </div>
              <div className="bg-indigo-100 rounded-lg border border-indigo-300 px-3 py-2.5">
                <p className="text-xs text-indigo-600 font-semibold uppercase tracking-wider leading-tight mb-1">Costo op.<br/>total lote</p>
                <p className="font-mono font-bold text-indigo-800">{fmtMoney(calc.b.costoOperativo)}</p>
              </div>
            </div>
            <div className="border-t border-indigo-200 pt-3">
              <p className="text-xs font-bold text-indigo-600 uppercase tracking-wider mb-1">Margen por Kg Ganado</p>
              <p className="text-xs text-indigo-500 mb-2">Precio venta − (Ración/día ÷ GPV/día)</p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="bg-white rounded-lg border border-indigo-200 px-3 py-2.5">
                  <p className="text-xs text-indigo-500 font-semibold uppercase tracking-wider leading-tight mb-1">Costo/kg<br/>ganado</p>
                  <p className="font-mono font-bold text-indigo-700">{fmtMoney(calc.b.costoKgGanado, 0)}</p>
                </div>
                <div className="bg-white rounded-lg border border-indigo-200 px-3 py-2.5">
                  <p className="text-xs text-indigo-500 font-semibold uppercase tracking-wider leading-tight mb-1">Precio<br/>venta/kg</p>
                  <p className="font-mono font-bold text-indigo-700">{fmtMoney(opB.precioVentaKg, 0)}</p>
                </div>
                <div className={`rounded-lg border px-3 py-2.5 ${calc.b.margenPorKg >= 0 ? "bg-emerald-100 border-emerald-300" : "bg-red-100 border-red-300"}`}>
                  <p className="text-xs font-semibold uppercase tracking-wider leading-tight mb-1 text-slate-500">Ganancia<br/>por kg</p>
                  <p className={`font-mono font-bold text-xl ${calc.b.margenPorKg >= 0 ? "text-emerald-700" : "text-red-600"}`}>{fmtMoney(calc.b.margenPorKg, 0)}</p>
                </div>
              </div>
            </div>
          </div>

          <Field label="Precio de venta gordo" value={opB.precioVentaKg} onChange={setO("precioVentaKg")} unit="$/kg" step={50} sliderMax={10000} />

          <div className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-4 space-y-3">
            <p className="text-xs font-black uppercase tracking-widest text-indigo-700">📐 Desglose Financiero del Encierre</p>
            <div className="bg-white rounded-lg border border-indigo-200 p-3 space-y-1">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-700 text-xs font-black flex items-center justify-center">1</span>
                <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">Margen de Producción</p>
              </div>
              <p className="text-xs text-slate-400">(Precio venta − Costo kg producido) × kg ganados totales</p>
              <div className="flex justify-between items-center">
                <span className="text-xs text-slate-500">({fmtMoney(opB.precioVentaKg, 0)} − {fmtMoney(calc.b.costoKgGanado, 0)}) × {fmtKg(calc.b.gpvTotal * base.cantidad)}</span>
                <span className={`font-mono font-bold text-lg ${calc.b.margenProduccion >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtMoney(calc.b.margenProduccion)}</span>
              </div>
            </div>
            <div className="bg-white rounded-lg border border-indigo-200 p-3 space-y-1">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-700 text-xs font-black flex items-center justify-center">2</span>
                <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">Margen Diferencial de Precio</p>
              </div>
              <p className="text-xs text-slate-400">(Precio venta − Precio compra) × peso de entrada</p>
              <div className="flex justify-between items-center">
                <span className="text-xs text-slate-500">({fmtMoney(opB.precioVentaKg, 0)} − {fmtMoney(base.precioCompraKg, 0)}) × {fmtKg(calc.b.pesoIngreso * base.cantidad)}</span>
                <span className={`font-mono font-bold text-lg ${calc.b.margenDiferencial >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtMoney(calc.b.margenDiferencial)}</span>
              </div>
            </div>
            <div className="bg-white rounded-lg border border-indigo-200 p-3 space-y-1">
              <div className="flex items-center gap-1.5 mb-1">
                <span className="w-5 h-5 rounded-full bg-red-100 text-red-700 text-xs font-black flex items-center justify-center">3</span>
                <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">Gastos del Encierre</p>
              </div>
              {[
                { label: "Costo operativo (ración + hotelería)", value: -calc.b.costoOperativo },
                { label: "Gastos de venta (flete + comisión)",  value: -calc.b.gastosVenta   },
              ].map((r, i) => (
                <div key={i} className="flex justify-between text-xs text-slate-500">
                  <span>{r.label}</span><span className="font-mono text-red-500">{fmtMoney(r.value)}</span>
                </div>
              ))}
            </div>
            <div className={`rounded-lg border-2 p-3 ${calc.b.margen >= 0 ? "bg-emerald-50 border-emerald-300" : "bg-red-50 border-red-300"}`}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <span className={`w-5 h-5 rounded-full text-xs font-black flex items-center justify-center ${calc.b.margen >= 0 ? "bg-emerald-200 text-emerald-800" : "bg-red-200 text-red-800"}`}>Σ</span>
                  <p className={`text-xs font-black uppercase tracking-wider ${calc.b.margen >= 0 ? "text-emerald-700" : "text-red-700"}`}>Margen Neto Total</p>
                </div>
                <span className={`font-mono font-black text-2xl ${calc.b.margen >= 0 ? "text-emerald-600" : "text-red-500"}`}>{fmtMoney(calc.b.margen)}</span>
              </div>
              <p className={`text-xs mt-1 ${calc.b.margen >= 0 ? "text-emerald-500" : "text-red-400"}`}>{fmtMoney(calc.b.margenPorCab)} por cabeza</p>
            </div>
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-4 py-3 flex items-center justify-between">
              <div>
                <p className="text-xs font-black uppercase tracking-widest text-amber-700">⚖️ Precio de Indiferencia</p>
                <p className="text-xs text-amber-600">Precio mínimo de venta para no perder dinero</p>
              </div>
              <div className="text-right">
                <p className="font-mono font-black text-2xl text-amber-800">{fmtMoney(calc.b.precioIndiferencia, 0)}/kg</p>
                <p className={`text-xs font-semibold ${opB.precioVentaKg >= calc.b.precioIndiferencia ? "text-emerald-600" : "text-red-500"}`}>
                  {opB.precioVentaKg >= calc.b.precioIndiferencia ? `▲ Margen de ${fmtMoney(opB.precioVentaKg - calc.b.precioIndiferencia, 0)}/kg` : `▼ Falta ${fmtMoney(calc.b.precioIndiferencia - opB.precioVentaKg, 0)}/kg`}
                </p>
              </div>
            </div>
          </div>

          {inflacionMensual > 0 && (
            <InflationIndicator precioCompra={base.precioCompraKg} precioVenta={opB.precioVentaKg}
              inflacionMensual={inflacionMensual} meses={mesesFeedlot} label="Feedlot" />
          )}
        </div>
      </div>

      <Divider />

      {/* ── MEJORA 4: Relación Compra-Venta ─────────────────────────────── */}
      {(() => {
        const rcvA = calc.relacionCV_A;
        const rcvB = calc.relacionCV_B;
        const colorRCV = (r) => r >= 1.6 ? "text-emerald-600" : r >= 1.3 ? "text-amber-600" : "text-red-500";
        const badgeRCV = (r) => r >= 1.6 ? "bg-emerald-100 border-emerald-300 text-emerald-700" : r >= 1.3 ? "bg-amber-100 border-amber-300 text-amber-700" : "bg-red-100 border-red-300 text-red-600";
        const labelRCV = (r) => r >= 1.6 ? "Excelente" : r >= 1.3 ? "Favorable" : r >= 1.0 ? "Ajustada" : "Desfavorable";
        return (
          <div className="rounded-2xl border-2 border-teal-200 bg-teal-50 p-5 space-y-3">
            <div className="flex items-center gap-2">
              <span className="w-7 h-7 rounded-lg bg-teal-500 flex items-center justify-center text-white text-xs font-black shrink-0">📐</span>
              <div>
                <p className="text-xs font-black uppercase tracking-widest text-teal-700">Relación Compra-Venta — Indicador Clave de Invernada</p>
                <p className="text-xs text-teal-500">Precio venta gordo ÷ Precio compra ternero · &gt;1.6 excelente · &gt;1.3 bueno · &lt;1.0 peligroso</p>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div className="bg-white rounded-xl border border-green-200 p-4 text-center">
                <p className="text-xs font-black uppercase tracking-widest text-green-700 mb-1">🌿 Invernada (A)</p>
                <p className="text-xs text-slate-400 mb-2">${fmt(opA.precioVentaKg)}/kg ÷ ${fmt(base.precioCompraKg)}/kg</p>
                <p className={`font-mono font-black text-4xl ${colorRCV(rcvA)}`}>{fmt(rcvA, 2)}</p>
                <span className={`mt-1 inline-block text-xs font-bold px-2.5 py-1 rounded-full border ${badgeRCV(rcvA)}`}>{labelRCV(rcvA)}</span>
              </div>
              <div className="bg-white rounded-xl border border-blue-200 p-4 text-center">
                <p className="text-xs font-black uppercase tracking-widest text-blue-700 mb-1">🏭 Feedlot (B)</p>
                <p className="text-xs text-slate-400 mb-2">${fmt(opB.precioVentaKg)}/kg ÷ ${fmt(base.precioCompraKg)}/kg</p>
                <p className={`font-mono font-black text-4xl ${colorRCV(rcvB)}`}>{fmt(rcvB, 2)}</p>
                <span className={`mt-1 inline-block text-xs font-bold px-2.5 py-1 rounded-full border ${badgeRCV(rcvB)}`}>{labelRCV(rcvB)}</span>
              </div>
            </div>
            <p className="text-xs text-teal-500 italic">⚠️ Una relación menor a 1.0 implica que el novillo gordo vale menos kg que el ternero comprado — negocio inviable.</p>
          </div>
        );
      })()}

      <Divider />

      {/* TABLA COMPARATIVA */}
      <SectionTitle icon="⚖️" color="text-slate-600">Comparación de Resultados</SectionTitle>
      <div className="table-scroll rounded-2xl border border-slate-200 shadow-sm">
        <div className="grid grid-cols-3 bg-slate-50 border-b border-slate-200">
          <div className="px-4 py-3 text-xs font-bold uppercase tracking-widest text-slate-400">Métrica</div>
          <div className={`px-4 py-3 border-l border-slate-200 ${calc.ganadorA ? "bg-green-50" : ""}`}>
            <div className="flex items-center gap-2">
              <span className="text-xs font-black uppercase tracking-wider text-green-700">🌿 Invernada</span>
              {calc.ganadorA && <span className="bg-emerald-500 text-white text-xs font-black px-2 py-0.5 rounded-full">✓ MEJOR</span>}
            </div>
          </div>
          <div className={`px-4 py-3 border-l border-slate-200 ${!calc.ganadorA ? "bg-blue-50" : ""}`}>
            <div className="flex items-center gap-2">
              <span className="text-xs font-black uppercase tracking-wider text-blue-700">🏭 Feedlot</span>
              {!calc.ganadorA && <span className="bg-emerald-500 text-white text-xs font-black px-2 py-0.5 rounded-full">✓ MEJOR</span>}
            </div>
          </div>
        </div>
        {[
          { label: "Inversión / costo de oportunidad", a: fmtMoney(calc.inversionBase), b: fmtMoney(calc.b.inversionB) },
          { label: "Peso de ingreso", a: fmtKg(base.pesoIngreso), b: fmtKg(calc.b.pesoIngreso) },
          { label: "GPV total / animal", a: fmtKg(calc.a.gpvTotal), b: fmtKg(calc.b.gpvTotal) },
          { label: "Peso de salida", a: fmtKg(calc.a.pesoSalida), b: fmtKg(calc.b.pesoSalida) },
          { label: "Costo operativo total", a: fmtMoney(calc.a.costoOperativo), b: fmtMoney(calc.b.costoOperativo) },
          { label: "Gastos de venta", a: fmtMoney(calc.a.gastosVenta), b: fmtMoney(calc.b.gastosVenta) },
          { label: "Ingreso neto de venta", a: fmtMoney(calc.a.ingresoNeto), b: fmtMoney(calc.b.ingresoNeto) },
        ].map((row, i) => (
          <div key={i} className={`grid grid-cols-3 border-b border-slate-100 ${i % 2 === 0 ? "bg-white" : "bg-slate-50/40"}`}>
            <div className="px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wider flex items-center">{row.label}</div>
            <div className={`px-4 py-3 border-l border-slate-100 font-mono text-sm text-slate-700 ${calc.ganadorA ? "bg-green-50/40" : ""}`}>{row.a}</div>
            <div className={`px-4 py-3 border-l border-slate-100 font-mono text-sm text-slate-700 ${!calc.ganadorA ? "bg-blue-50/40" : ""}`}>{row.b}</div>
          </div>
        ))}
        <div className="grid grid-cols-3 border-t-2 border-slate-300">
          <div className="px-4 py-5 bg-slate-100 flex flex-col justify-center">
            <span className="text-xs font-black uppercase tracking-widest text-slate-600">Margen Neto Total</span>
            <span className="text-xs text-slate-400 mt-0.5">después de todos los costos</span>
          </div>
          {[
            { margen: calc.a.margen, pCab: calc.a.margenPorCab, win: calc.ganadorA },
            { margen: calc.b.margen, pCab: calc.b.margenPorCab, win: !calc.ganadorA },
          ].map(({ margen, pCab, win }, i) => (
            <div key={i} className={`px-4 py-5 border-l border-slate-300 ${win ? "bg-emerald-50" : "bg-white"}`}>
              <p className={`font-mono font-black text-3xl tabular-nums ${win ? "text-emerald-600" : margen < 0 ? "text-red-500" : "text-slate-700"}`}>{fmtMoney(margen)}</p>
              <p className={`text-xs font-mono mt-1 ${win ? "text-emerald-500" : "text-slate-400"}`}>{fmtMoney(pCab)} por cabeza</p>
            </div>
          ))}
        </div>
      </div>

      {/* Winner banner */}
      {(() => {
        const empate = calc.a.margen === calc.b.margen;
        const diff = Math.abs(calc.a.margen - calc.b.margen);
        const diffCab = Math.abs(calc.a.margenPorCab - calc.b.margenPorCab);
        const ganadorNombre = calc.ganadorA ? "Invernada a Campo" : "Terminación en Feedlot";
        const perdedorNombre = calc.ganadorA ? "Feedlot" : "Invernada";

        // Build a brief "why" explanation
        let why = "";
        if (!empate) {
          const ganCosto = calc.ganadorA ? calc.a.costoOperativo : calc.b.costoOperativo;
          const perCosto = calc.ganadorA ? calc.b.costoOperativo : calc.a.costoOperativo;
          const ganIngreso = calc.ganadorA ? calc.a.ingresoNeto : calc.b.ingresoNeto;
          const perIngreso = calc.ganadorA ? calc.b.ingresoNeto : calc.a.ingresoNeto;
          const razones = [];
          if (ganIngreso > perIngreso) razones.push(`mayor ingreso neto (${fmtMoney(ganIngreso)} vs ${fmtMoney(perIngreso)})`);
          if (ganCosto < perCosto) razones.push(`menor costo operativo (${fmtMoney(ganCosto)} vs ${fmtMoney(perCosto)})`);
          if (razones.length === 0) razones.push(`mejor combinación de precio de venta y costos`);
          why = razones.join(" y ");
        }

        return (
          <div className="rounded-2xl px-5 py-5 flex items-start gap-4" style={{ background: empate ? "#F1F4F0" : "#E9F4EC", border: `1px solid ${empate ? "#DDE6DA" : "#CFE7D6"}` }}>
            <span className="text-3xl shrink-0 mt-0.5">{empate ? "⚖️" : "🏆"}</span>
            <div>
              <p className="font-bold" style={{ fontFamily: "'Space Grotesk','Plus Jakarta Sans',sans-serif", color: empate ? "#163049" : "#1F6E33", fontSize: 17, margin: 0 }}>
                {empate
                  ? "Ambas opciones arrojan el mismo resultado"
                  : `${ganadorNombre} es la opción más rentable`}
              </p>
              {!empate && (
                <>
                  <p className="text-sm" style={{ color: "#5A6B6E", margin: "5px 0 0" }}>
                    Diferencia de <span className="font-bold" style={{ color: "#1F6E33" }}>{fmtMoney(diff)}</span> en el margen total &nbsp;·&nbsp; <span className="font-bold" style={{ color: "#1F6E33" }}>{fmtMoney(diffCab)}</span> por cabeza
                  </p>
                  <p className="text-xs" style={{ color: "#66767B", margin: "7px 0 0", paddingTop: 7, borderTop: "1px solid rgba(22,48,73,.08)" }}>
                    <span className="font-semibold">¿Por qué?</span> {ganadorNombre} genera {why}. El {perdedorNombre} queda {calc.ganadorA ? calc.b.margen < 0 ? "en pérdida" : "por debajo" : calc.a.margen < 0 ? "en pérdida" : "por debajo"} con un margen de <span className="font-semibold">{fmtMoney(calc.ganadorA ? calc.b.margen : calc.a.margen)}</span>.
                  </p>
                </>
              )}
            </div>
          </div>
        );
      })()}
      {/* ── Gráficos Comparador ─────────────────────────────────────── */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <GraficoCostos
          titulo="Distribución Costos Invernada"
          data={[
            { name: "Inversión base",    value: calc.inversionBase },
            { name: "Pastoreo (A)",      value: calc.a.costoPastoreo },
            { name: "Suplemento (A)",    value: calc.a.costoSuplementacion },
            { name: "Gastos venta (A)",  value: calc.a.gastosVenta },
          ]}
        />
        <GraficoBarras
          titulo="Invernada vs Feedlot"
          data={[
            { name: "Invernada", ingreso: Math.max(0, calc.a.margen), inversion: Math.max(0, -calc.a.margen) },
            { name: "Feedlot",   ingreso: Math.max(0, calc.b.margen), inversion: Math.max(0, -calc.b.margen) },
          ]}
        />
      </div>

      {/* Plan de pago diferido — sobre la inversión de compra */}
      <PlanPago montoTotal={calc.inversionBase} inflacionMensual={inflacionMensual} color="emerald" />

      {/* Asesor IA — Comparador Invernada */}
      <AsesorIA
        color="violet"
        titulo="Análisis del comparador de invernada"
        placeholder="Ej: ¿Qué opción conviene? ¿Cuál es el riesgo de cada escenario? ¿A qué precio se empatan?"
        contexto={calc ? [
          `Comparador Invernada — ${base.cantidad} cab`,
          `Compra: ${base.pesoIngreso} kg/cab a $${base.precioCompraKg}/kg`,
          `Inversión base: ${fmtMoney(calc.inversionBase)}`,
          `Opción A (pasto): Margen ${fmtMoney(calc.a.margen)} | Venta $${opA.precioVentaKg}/kg | ${opA.mesesRecria} meses`,
          `Opción B (feedlot): Margen ${fmtMoney(calc.b.margen)} | Venta $${opB.precioVentaKg}/kg | ${opB.diasEncierre} días`,
          `Ganador: ${calc.ganadorA ? "Opción A — pasto" : "Opción B — feedlot"}`,
          `Relación compra/venta A: ${calc.relacionCV_A.toFixed(2)} | B: ${calc.relacionCV_B.toFixed(2)}`,
          `Inflación: ${inflacionMensual}%/mes`,
        ].join("\n") : "Sin datos"}
      />


      {/* Guardar simulación */}
      <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
        <BotonExportarPDF color="emerald"
          titulo={`Comparador Invernada — ${fmt(base.cantidad)} cab`}
          subtitulo={`Pasto vs Feedlot · Ganador: ${calc.ganadorA ? "Invernada a Campo" : "Terminación en Feedlot"}`}
          secciones={[
            { grupo: "Compra inicial" },
            { label: "Cantidad", value: `${fmt(base.cantidad)} cab` },
            { label: "Peso ingreso", value: `${fmt(base.pesoIngreso)} kg` },
            { label: "Precio compra", value: `$${fmt(base.precioCompraKg)}/kg` },
            { label: "Inversión base", value: fmtMoney(calc.inversionBase), destacado: true, color: "#065f46" },

            { grupo: "Opción A — Invernada a campo (pasto)" },
            { label: "Meses recría", value: `${fmt(opA.mesesRecria)} meses` },
            { label: "GPV total", value: `${fmt(calc.a.gpvTotal, 0)} kg` },
            { label: "Peso salida", value: `${fmt(calc.a.pesoSalida, 0)} kg` },
            { label: "Precio venta", value: `$${fmt(opA.precioVentaKg)}/kg` },
            { label: "Costo pastoreo", value: fmtMoney(calc.a.costoPastoreo) },
            { label: "Costo suplementación", value: fmtMoney(calc.a.costoSuplementacion) },
            { label: "Ingreso neto", value: fmtMoney(calc.a.ingresoNeto) },
            { label: "Margen A", value: fmtMoney(calc.a.margen), destacado: true, color: calc.ganadorA ? "#065f46" : "#64748b" },
            { label: "Margen/cabeza A", value: fmtMoney(calc.a.margenPorCab) },

            { grupo: "Opción B — Terminación en feedlot" },
            { label: "Días encierre", value: `${fmt(opB.diasEncierre)} días` },
            { label: "GPV total", value: `${fmt(calc.b.gpvTotal, 0)} kg` },
            { label: "Peso salida", value: `${fmt(calc.b.pesoSalida, 0)} kg` },
            { label: "Precio venta", value: `$${fmt(opB.precioVentaKg)}/kg` },
            { label: "Costo ración/animal", value: fmtMoney(calc.b.costoRacionPorAnimal) },
            { label: "Costo hotelería/animal", value: fmtMoney(calc.b.costoHoteleriaPorAnimal) },
            { label: "Costo kg ganado", value: `$${fmt(calc.b.costoKgGanado, 0)}/kg` },
            { label: "Ingreso neto", value: fmtMoney(calc.b.ingresoNeto) },
            { label: "Margen B", value: fmtMoney(calc.b.margen), destacado: true, color: !calc.ganadorA ? "#065f46" : "#64748b" },
            { label: "Margen/cabeza B", value: fmtMoney(calc.b.margenPorCab) },

            { grupo: "Veredicto" },
            { label: "Ganador", value: calc.ganadorA ? "Invernada a Campo" : "Terminación en Feedlot", destacado: true, color: "#065f46" },
            { label: "Diferencia de margen", value: fmtMoney(Math.abs(calc.a.margen - calc.b.margen)) },
            { label: "Inflación aplicada", value: `${inflacionMensual}%/mes` },
          ]}
        />
        {onAgregarAlCampo && (
          <div className="rounded-2xl border-2 border-emerald-200 bg-emerald-50 p-4 space-y-3 mb-2">
            <p className="text-xs font-black uppercase tracking-widest text-emerald-700">🚀 Ejecutar Movimiento — Agregar novillos a Mi Campo</p>
            <p className="text-xs text-emerald-600">Incorporar <span className="font-black">{base.cantidad} novillos</span> — elegí dónde:</p>
            <div className="grid grid-cols-2 gap-2">
              <button onClick={() => onAgregarAlCampo({ categoria:"novillos-campo", cantidad: base.cantidad })}
                className="bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Terminación campo
              </button>
              <button onClick={() => onAgregarAlCampo({ categoria:"novillos-feedlot", cantidad: base.cantidad })}
                className="bg-purple-600 hover:bg-purple-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                + Terminación feedlot
              </button>
            </div>
          </div>
        )}
        <BotonGuardarSim color="emerald" onToast={onToast} onGuardar={() => {
          const winner = calc.ganadorA ? "Invernada" : "Feedlot";
          onGuardar({
            tab: "invernada",
            nombre: `Comparador: ${fmt(base.cantidad)} cab ${fmt(base.pesoIngreso)}kg → ${winner} gana`,
            kpiLabel: "Ganador",
            kpiValue: winner,
            params: [
              { label: "Cantidad", value: `${fmt(base.cantidad)} cab` },
              { label: "Peso ingreso", value: `${fmt(base.pesoIngreso)} kg` },
              { label: "Precio compra", value: `$${fmt(base.precioCompraKg)}/kg` },
              { label: "GPV pasto (A)", value: `${fmt(opA.gpvDiaria, 1)} kg/día` },
              { label: "Meses recría (A)", value: `${fmt(opA.mesesRecria)} meses` },
              { label: "Precio venta (A)", value: `$${fmt(opA.precioVentaKg)}/kg` },
              { label: "Supl. pasto (A)", value: `${opA.mesesSuplementActivos.length} meses × $${fmt(opA.costoSuplementoMensual)}/mes` },
              { label: "GPV feedlot (B)", value: `${fmt(opB.gpvDiaria, 1)} kg/día` },
              { label: "Días encierre (B)", value: `${fmt(opB.diasEncierre)} días` },
              { label: "Costo ración (B)", value: `$${fmt(opB.costoRacionDiaria)}/día` },
              { label: "Hotelería (B)", value: `$${fmt(opB.costoHoteleriadiaria)}/día` },
              { label: "Precio venta (B)", value: `$${fmt(opB.precioVentaKg)}/kg` },
              { label: "INMAG Invernada", value: `${fmt(inmagInvernada)} kg/mes` },
              { label: "Precio novillo INMAG", value: `$${fmt(precioNovilloInmag)}/kg` },
              { label: "Flete compra", value: gastos.fleteCompraOn ? `${fmt(gastos.kmCompra)} km × $${fmt(gastos.precioKmCompra)}/km` : "Desactivado" },
              { label: "Flete venta", value: gastos.fleteVentaOn ? `${fmt(gastos.kmVenta)} km × $${fmt(gastos.precioKmVenta)}/km` : "Desactivado" },
              { label: "Com. compra", value: gastos.comisionCompraOn ? `${gastos.comisionCompra}%` : "Desactivado" },
              { label: "Com. venta", value: gastos.comisionVentaOn ? `${gastos.comisionVenta}%` : "Desactivado" },
            ],
            detalle: [
              { label: "Inversión real total", value: fmtMoney(calc.inversionBase) },
              { label: "Peso salida (A)", value: `${fmt(calc.a.pesoSalida)} kg` },
              { label: "Costo operativo (A)", value: fmtMoney(calc.a.costoOperativo) },
              { label: "Ingreso neto (A)", value: fmtMoney(calc.a.ingresoNeto) },
              { label: "Margen (A)", value: fmtMoney(calc.a.margen) },
              { label: "Margen/cab (A)", value: fmtMoney(calc.a.margenPorCab) },
              { label: "Peso salida (B)", value: `${fmt(calc.b.pesoSalida)} kg` },
              { label: "Costo operativo (B)", value: fmtMoney(calc.b.costoOperativo) },
              { label: "Ingreso neto (B)", value: fmtMoney(calc.b.ingresoNeto) },
              { label: "Margen (B)", value: fmtMoney(calc.b.margen) },
              { label: "Margen/cab (B)", value: fmtMoney(calc.b.margenPorCab) },
              { label: "Diferencia", value: fmtMoney(Math.abs(calc.a.margen - calc.b.margen)) },
            ],
          });
        }} />
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// GLOBAL PANEL
// ═══════════════════════════════════════════════════════════════════════════
function GInput({ label, value, onChange, unit, borderColor = "border-emerald-300", textColor = "text-emerald-800", step = 1 }) {
  const labelColor = textColor.replace("-800", "-700");
  const numVal = Number(value) || 0;
  const [inputStr, setInputStr] = useState(null);

  // MEJORA 3: Long-press for GInput too
  const incFn = useCallback(() => onChange(Math.round((numVal + step) * 10) / 10), [numVal, step, onChange]);
  const decFn = useCallback(() => onChange(Math.max(0, Math.round((numVal - step) * 10) / 10)), [numVal, step, onChange]);
  const incPress = useLongPress(incFn);
  const decPress = useLongPress(decFn);

  const handleGInputChange = (e) => {
    const raw = e.target.value;
    setInputStr(raw);
    if (raw === '' || raw === '-') return;
    let v = Math.max(0, Number(raw));
    if (step < 1) v = Math.round(v * 10) / 10;
    onChange(v);
  };

  const handleGInputBlur = () => {
    if (inputStr === '' || inputStr === null) onChange(0);
    setInputStr(null);
  };

  return (
    <div className="flex flex-col gap-1">
      <label className={`text-xs font-semibold tracking-wider uppercase ${labelColor}`}>{label}</label>
      <div className={`flex items-stretch rounded-xl border-2 ${borderColor} overflow-hidden`} style={{minHeight:"48px"}}>
        <button {...decPress}
          className={`w-11 shrink-0 bg-white/60 hover:bg-white active:bg-white/40 ${textColor} font-black text-xl flex items-center justify-center transition-all touch-manipulation select-none`}
          style={{minWidth:"2.75rem"}}>−</button>
        <div className="flex-1 flex flex-col items-center justify-center min-w-0">
          <input type="number" min={0} step={step}
            value={inputStr !== null ? inputStr : value}
            onChange={handleGInputChange}
            onBlur={handleGInputBlur}
            onFocus={(e) => { setInputStr(String(value)); e.target.select(); }}
            onKeyDown={(e) => { if (e.key === "Enter") e.target.blur(); }}
            className={`w-full bg-transparent text-center text-sm font-mono font-bold ${textColor} py-1
              [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none focus:outline-none`} />
          <span className={`text-xs font-mono ${labelColor} opacity-60 leading-none pb-1`}>{unit}</span>
        </div>
        <button {...incPress}
          className={`w-11 shrink-0 bg-white/60 hover:bg-white active:bg-white/40 ${textColor} font-black text-xl flex items-center justify-center transition-all touch-manipulation select-none border-l-2 ${borderColor}`}
          style={{minWidth:"2.75rem"}}>+</button>
      </div>
    </div>
  );
}

function GlobalPanel({ global: _global, setGlobal: _sg, gastos: _gastos, setGastos: _sgs }) {
  // Lee directamente del store — cambios aquí se propagan a todos los simuladores
  const global    = useGlobal();
  const gastos    = useGastos();
  const setGlobal = (p) => vacaStore.getState().setGlobal(p);
  const setGastos = (p) => vacaStore.getState().setGastos(p);
  const set = (k) => (v) => setGlobal((p) => ({ ...p, [k]: v }));
  const [open, setOpen] = useState(false);

  // MEJORA 1: Fijar / Guardar state
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    setSaved(false);
    try {
      await new Promise((r) => setTimeout(r, 600)); // simulated delay
      // Para persistir: integrá tu backend/API acá con fetch()
    } catch(e) { console.warn("Save error:", e); }
    setSaving(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  };

  const chips = [
    { label: `INMAG V ${global.inmagVientres} kg`, color: "bg-violet-100 text-violet-700 border-violet-300 shadow-violet-100" },
    { label: `INMAG I ${global.inmagInvernada} kg`, color: "bg-emerald-100 text-emerald-700 border-emerald-300 shadow-emerald-100" },
    { label: `Novillo $${fmt(global.precioNovilloInmag)}/kg`, color: "bg-sky-100 text-sky-700 border-sky-300 shadow-sky-100" },
    { label: `Inflación ${global.inflacionMensual}%/m`, color: "bg-orange-100 text-orange-700 border-orange-300 shadow-orange-100" },
    { label: `USD $${fmt(global.dolar || 1420)}`, color: "bg-blue-100 text-blue-700 border-blue-300 shadow-blue-100" },
  ];

  return (
    <div className="rounded-2xl border-2 border-emerald-200 shadow-md mb-6" style={{background:"linear-gradient(135deg,#ecfdf5,#f0fdff,#f5f3ff)"}}>
      <button onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between px-5 py-4 text-left">
        <div className="flex items-center gap-3">
          <span className="w-7 h-7 rounded-lg bg-emerald-500 flex items-center justify-center text-white text-xs font-black shrink-0">⚙</span>
          <div>
            <p className="text-xs font-black uppercase tracking-widest text-emerald-700">Configuración Global · Gastos Comerciales</p>
            <p className="text-xs text-emerald-600">INMAG · Precio novillo · Inflación · Fletes · Comisiones</p>
          </div>
        </div>
        <span className={`text-emerald-500 font-black text-lg transition-transform duration-200 ${open ? "rotate-180" : ""}`}>⌄</span>
      </button>

      {!open && (
        <div className="flex flex-wrap gap-2 px-5 pb-4">
          {chips.map((c) => (
            <span key={c.label} className={`text-xs px-2.5 py-1 rounded-full font-semibold border ${c.color}`}>{c.label}</span>
          ))}
          {gastos.fleteCompraOn && (
            <span className="text-xs px-2.5 py-1 rounded-full font-semibold border bg-red-50 text-red-600 border-red-200">
              Flete C {fmtMoney(gastos.kmCompra * gastos.precioKmCompra)}
            </span>
          )}
          {gastos.comisionCompraOn && (
            <span className="text-xs px-2.5 py-1 rounded-full font-semibold border bg-red-50 text-red-600 border-red-200">
              Com. C {gastos.comisionCompra}%
            </span>
          )}
          {gastos.fleteVentaOn && (
            <span className="text-xs px-2.5 py-1 rounded-full font-semibold border bg-red-50 text-red-600 border-red-200">
              Flete V {fmtMoney(gastos.kmVenta * gastos.precioKmVenta)}
            </span>
          )}
          {gastos.comisionVentaOn && (
            <span className="text-xs px-2.5 py-1 rounded-full font-semibold border bg-red-50 text-red-600 border-red-200">
              Com. V {gastos.comisionVenta}%
            </span>
          )}
        </div>
      )}

      {open && (
        <div className="px-5 pb-5 space-y-5 border-t border-emerald-200/60 pt-4">
          <div>
            <p className="text-xs font-black uppercase tracking-widest text-emerald-700 mb-3">📐 Variables INMAG e Inflación</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-4">
              <div className="bg-white/80 rounded-xl border border-violet-200 p-3 space-y-2">
                <div className="flex items-center gap-1.5">
                  <span>🐄</span>
                  <span className="text-xs font-black uppercase tracking-widest text-violet-700">INMAG Vientres</span>
                </div>
                <GInput label="kg / mes / animal" value={global.inmagVientres} onChange={set("inmagVientres")} unit="kg/mes" borderColor="border-violet-300" textColor="text-violet-800" />
                <div className="bg-violet-50 rounded-lg px-3 py-1.5">
                  <p className="text-xs text-violet-500">Costo / mes / cab</p>
                  <p className="font-mono font-bold text-violet-700">{fmtMoney(global.inmagVientres * global.precioNovilloInmag)}</p>
                </div>
                <p className="text-xs text-violet-400 italic">Solo aplica en Proyecto Vientres</p>
              </div>
              <div className="bg-white/80 rounded-xl border border-green-200 p-3 space-y-2">
                <div className="flex items-center gap-1.5">
                  <span>🌿</span>
                  <span className="text-xs font-black uppercase tracking-widest text-green-700">INMAG Invernada</span>
                </div>
                <GInput label="kg / mes / animal" value={global.inmagInvernada} onChange={set("inmagInvernada")} unit="kg/mes" borderColor="border-green-300" textColor="text-green-800" />
                <div className="bg-green-50 rounded-lg px-3 py-1.5">
                  <p className="text-xs text-green-500">Costo / mes / cab</p>
                  <p className="font-mono font-bold text-green-700">{fmtMoney(global.inmagInvernada * global.precioNovilloInmag)}</p>
                </div>
                <p className="text-xs text-green-400 italic">Solo aplica en Comparador</p>
              </div>
              <div className="bg-white/80 rounded-xl border border-emerald-200 p-3 space-y-2">
                <div className="flex items-center gap-1.5">
                  <span>💲</span>
                  <span className="text-xs font-black uppercase tracking-widest text-emerald-700">Precio Novillo INMAG</span>
                </div>
                <GInput label="Precio de referencia" value={global.precioNovilloInmag} onChange={set("precioNovilloInmag")} unit="$/kg" step={50} />
              </div>
              <div className="bg-white/80 rounded-xl border border-orange-200 p-3 space-y-2">
                <div className="flex items-center gap-1.5">
                  <span>📈</span>
                  <span className="text-xs font-black uppercase tracking-widest text-orange-700">Inflación mensual</span>
                </div>
                <GInput label="Estimación mensual" value={global.inflacionMensual} onChange={set("inflacionMensual")} unit="%" borderColor="border-orange-200" textColor="text-orange-700" step={0.1} />
                <GInput label="Dólar ($/USD)" value={global.dolar || 1420} onChange={set("dolar")} unit="$/USD" borderColor="border-blue-200" textColor="text-blue-700" step={10} />
              </div>
            </div>
          </div>
          <div>
            <p className="text-xs font-black uppercase tracking-widest text-slate-600 mb-3">🧾 Gastos Comerciales</p>
            <GastosComerciales gastos={gastos} setGastos={setGastos} />
          </div>

          {/* MEJORA 1: Botón Fijar */}
          <div className="flex items-center justify-between border-t border-emerald-200 pt-4">
            <div>
              <p className="text-xs font-black uppercase tracking-widest text-emerald-700">💾 Guardar configuración</p>
              <p className="text-xs text-emerald-500 mt-0.5">Presioná "Fijar" para guardar la configuración actual</p>
            </div>
            <SaveButton onSave={handleSave} saving={saving} saved={saved} />
          </div>
        </div>
      )}
    </div>
  );
}


// ═══════════════════════════════════════════════════════════════════════════
// HISTORIAL DE SIMULACIONES
// ═══════════════════════════════════════════════════════════════════════════
const TAB_COLORS = {
  poder:     { bg: "bg-sky-50",    border: "border-sky-200",    badge: "bg-sky-500",    text: "text-sky-700",    icon: "⇄" },
  vientres:  { bg: "bg-violet-50", border: "border-violet-200", badge: "bg-violet-500", text: "text-violet-700", icon: "🐄" },
  invernada: { bg: "bg-emerald-50",border: "border-emerald-200",badge: "bg-emerald-600",text: "text-emerald-700",icon: "⚖️" },
};


/* ═══ Comparador de simulaciones guardadas ═══ */
function ComparadorSims({ sims }) {
  const parseNum = (s) => {
    const str = String(s ?? "");
    if (str.includes(":") || str.includes("\u00b7")) return null;
    const m = str.replace(/[^0-9.,-]/g, "");
    if (!m) return null;
    const v = parseFloat(m.replace(/\./g, "").replace(",", "."));
    return isNaN(v) ? null : v;
  };
  const dirDe = (label) => {
    const l = String(label).toLowerCase();
    if (/(costo|inversi|gasto|flete|comisi|precio compra)/.test(l)) return "min";
    if (/(roi|margen|ganancia|ingreso|retorno|sobrante|comprable|cabeza|rinde|neto|kpi)/.test(l)) return "max";
    return null;
  };
  const labelsDe = (key) => { const out = []; sims.forEach(s => (s[key] || []).forEach(p => { if (!out.includes(p.label)) out.push(p.label); })); return out; };
  const celda = (s, key, label) => { const f = (s[key] || []).find(p => p.label === label); return f ? f.value : "\u2014"; };
  const mejorIdx = (key, label) => {
    const d = dirDe(label); if (!d) return -1;
    const vals = sims.map(s => parseNum(celda(s, key, label)));
    if (vals.some(v => v == null)) return -1;
    const t = d === "max" ? Math.max(...vals) : Math.min(...vals);
    return vals.filter(v => v === t).length === 1 ? vals.indexOf(t) : -1;
  };
  const fechaDe = (id) => { try { return new Date(id).toLocaleDateString("es-AR"); } catch (e) { return ""; } };
  const Fila = ({ label, cells, best, strong }) => (
    <tr className="border-t" style={{ borderColor: "#EEF2EE", background: strong ? "#F4FAF5" : "transparent" }}>
      <td className="py-2 pr-3 text-xs font-bold" style={{ color: "#163049" }}>{label}</td>
      {cells.map((c, i) => (
        <td key={i} className="py-2 px-2 text-right text-xs font-black tabular-nums" style={{ color: "#163049", background: best === i ? "#E9F4EC" : "transparent", borderRadius: 8 }}>
          {c}{best === i ? " \u2713" : ""}
        </td>
      ))}
    </tr>
  );
  const kpiIguales = new Set(sims.map(x => x.kpiLabel)).size === 1;
  const kpiBest = (() => {
    if (!kpiIguales) return -1;
    const vals = sims.map(s => parseNum(s.kpiValue));
    if (vals.some(v => v == null)) return -1;
    const d = dirDe(sims[0].kpiLabel) || "max";
    const t = d === "max" ? Math.max(...vals) : Math.min(...vals);
    return vals.filter(v => v === t).length === 1 ? vals.indexOf(t) : -1;
  })();
  return (
    <div className="rounded-2xl p-4 overflow-x-auto" style={{ background: "#fff", border: "2px solid #163D44" }}>
      <p className="text-sm font-black mb-1" style={{ fontFamily: DISPLAY, color: "#163049" }}>\u2696 Frente a frente</p>
      <p className="text-[11px] mb-2" style={{ color: "#8A9A9E" }}>El \u2713 marca el mejor valor de cada fila (solo cuando los n\u00fameros son comparables). Es m\u00e1s \u00fatil entre simulaciones del mismo tipo.</p>
      <table className="w-full" style={{ minWidth: 460 }}>
        <thead>
          <tr>
            <th></th>
            {sims.map(s => (
              <th key={s.id} className="text-right px-2 pb-1">
                <p className="text-xs font-black leading-tight" style={{ fontFamily: DISPLAY, color: "#163049" }}>{String(s.nombre || "").slice(0, 44)}</p>
                <p className="text-[10px] font-bold" style={{ color: "#8A9A9E" }}>{s.tab} \u00b7 {fechaDe(s.id)}</p>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <Fila label={"\u2b50 " + (kpiIguales ? (sims[0].kpiLabel || "KPI") : "KPI")} cells={sims.map(s => (kpiIguales ? "" : (s.kpiLabel ? s.kpiLabel + ": " : "")) + (s.kpiValue ?? "\u2014"))} best={kpiBest} strong />
          {labelsDe("params").length > 0 && (
            <tr><td colSpan={sims.length + 1} className="pt-3 pb-1 text-[10px] font-black uppercase tracking-widest" style={{ color: "#8A9A9E" }}>Supuestos</td></tr>
          )}
          {labelsDe("params").map(l => <Fila key={"p" + l} label={l} cells={sims.map(s => celda(s, "params", l))} best={mejorIdx("params", l)} />)}
          {labelsDe("detalle").length > 0 && (
            <tr><td colSpan={sims.length + 1} className="pt-3 pb-1 text-[10px] font-black uppercase tracking-widest" style={{ color: "#8A9A9E" }}>Resultados</td></tr>
          )}
          {labelsDe("detalle").map(l => <Fila key={"d" + l} label={l} cells={sims.map(s => celda(s, "detalle", l))} best={mejorIdx("detalle", l)} />)}
        </tbody>
      </table>
    </div>
  );
}

function SimulacionesPanel({ simulaciones, onBorrar, onBorrarTodas }) {
  const [expandida, setExpandida] = useState(null);
  const [seccion, setSeccion] = useState({}); // { [id]: "resultados" | "params" }

  const getSec = (id) => seccion[id] || "resultados";
  const setSec = (id, v) => setSeccion((p) => ({ ...p, [id]: v }));
  const [compareOn, setCompareOn] = useState(false);
  const [compSel, setCompSel] = useState([]);

  if (simulaciones.length === 0) {
    return (
      <div className="rounded-2xl border-2 border-dashed border-slate-200 bg-white p-8 text-center mt-6">
        <p className="text-3xl mb-2">📋</p>
        <p className="font-black text-slate-400 text-sm uppercase tracking-widest">Sin simulaciones guardadas</p>
        <p className="text-xs text-slate-300 mt-1">Usá el botón "Guardar simulación" en cada módulo para registrar tus escenarios.</p>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border-2 border-slate-100 bg-white shadow-xl mt-6 overflow-hidden card-hover">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4 border-b-2 border-slate-100" style={{background:"linear-gradient(135deg,#f8fafc,#f0fdf4)"}}>
        <div className="flex items-center gap-3">
          <span className="w-7 h-7 rounded-lg bg-slate-700 flex items-center justify-center text-white text-xs font-black shrink-0">📋</span>
          <div>
            <p className="text-xs font-black uppercase tracking-widest text-slate-700">Simulaciones Guardadas</p>
            <p className="text-xs text-slate-400">{simulaciones.length} registro{simulaciones.length !== 1 ? "s" : ""}</p>
          </div>
        </div>
        <button onClick={onBorrarTodas}
          className="text-xs font-bold text-red-400 hover:text-red-600 border border-red-200 hover:border-red-400 px-3 py-1.5 rounded-lg transition-all">
          🗑 Borrar todas
        </button>
      </div>

      {/* Comparador */}
      <div className="px-4 py-2 flex items-center justify-between gap-2 border-b border-slate-100" style={{ background: "#F4FAF5" }}>
        <p className="text-[11px] font-bold" style={{ color: "#5A6B6E" }}>{compareOn ? ("Eleg\u00ed 2 o 3 para comparar (" + compSel.length + "/3)") : "Pon\u00e9 tus simulaciones frente a frente"}</p>
        <button onClick={() => { setCompareOn(v => !v); setCompSel([]); }}
          className="text-xs font-black px-3 py-1.5 rounded-full shrink-0"
          style={compareOn ? { background: "#163D44", color: "#fff" } : { background: "#fff", border: "1px solid #C9D6CC", color: "#163D44" }}>
          \u2696 {compareOn ? "Cerrar comparador" : "Comparar"}
        </button>
      </div>
      {compareOn && compSel.length >= 2 && (
        <div className="px-3 py-3" style={{ background: "#F4FAF5" }}>
          <ComparadorSims sims={simulaciones.filter(s => compSel.includes(s.id))} />
        </div>
      )}
      {/* List */}
      <div className="divide-y divide-slate-100">
        {simulaciones.map((sim) => {
          const c = TAB_COLORS[sim.tab] || TAB_COLORS.poder;
          const isOpen = expandida === sim.id;
          const activeTab = getSec(sim.id);
          const hasParams = sim.params && sim.params.length > 0;
          return (
            <div key={sim.id} className={`${c.bg} transition-all`}>
              {/* Row header */}
              <div className="flex items-center gap-3 px-4 py-3">
                {compareOn && (
                  <input type="checkbox" checked={compSel.includes(sim.id)}
                    onChange={() => setCompSel(p => p.includes(sim.id) ? p.filter(x => x !== sim.id) : (p.length >= 3 ? p : [...p, sim.id]))}
                    style={{ width: 18, height: 18, accentColor: "#163D44", flexShrink: 0 }} />
                )}
                {/* Category badge */}
                <div className="flex flex-col items-center gap-0.5 shrink-0">
                  <span className={`w-7 h-7 rounded-lg ${c.badge} text-white text-sm flex items-center justify-center`}>
                    {c.icon}
                  </span>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className={`text-xs font-black px-2 py-0.5 rounded-full border ${c.badge} text-white`}>
                      {sim.categoriaLabel || sim.tab}
                    </span>
                    <p className={`font-black text-sm ${c.text} truncate`}>{sim.nombre}</p>
                  </div>
                  <p className="text-xs text-slate-400 mt-0.5">{sim.fecha}</p>
                </div>
                {/* KPI pill */}
                <span className={`shrink-0 text-xs font-black px-2.5 py-1 rounded-full ${c.badge} text-white`}>
                  {sim.kpiLabel}: {sim.kpiValue}
                </span>
                {/* Expand */}
                <button
                  onClick={() => setExpandida(isOpen ? null : sim.id)}
                  title={isOpen ? "Colapsar" : "Ver detalle completo"}
                  className={`shrink-0 text-xs font-black px-2.5 py-1.5 rounded-lg border transition-all select-none
                    ${isOpen
                      ? `${c.badge} text-white border-transparent`
                      : `bg-white ${c.text} border-current opacity-70 hover:opacity-100`}`}>
                  {isOpen ? "⌃ Cerrar" : "⌄ Detalle"}
                </button>
                {/* Delete */}
                <button onClick={() => onBorrar(sim.id)}
                  className="text-slate-300 hover:text-red-500 text-lg font-black px-1 transition-all select-none shrink-0">
                  ×
                </button>
              </div>

              {/* Expanded detail */}
              {isOpen && (
                <div className="px-4 pb-4 space-y-3">
                  {/* Section tabs */}
                  {hasParams && (
                    <div className="flex gap-1 border-b border-white/60 pb-2">
                      {[
                        { id: "resultados", label: "📊 Resultados" },
                        { id: "params",     label: "⚙️ Parámetros técnicos" },
                      ].map((t) => (
                        <button key={t.id} onClick={() => setSec(sim.id, t.id)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-black transition-all
                            ${activeTab === t.id
                              ? `${c.badge} text-white shadow-sm`
                              : `bg-white/60 ${c.text} hover:bg-white`}`}>
                          {t.label}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Content grid */}
                  <div className="bg-white/70 rounded-xl border border-white p-3 grid grid-cols-2 md:grid-cols-3 gap-x-4 gap-y-3">
                    {(activeTab === "params" && hasParams ? sim.params : sim.detalle).map((d, i) => (
                      <div key={i} className="flex flex-col">
                        <span className="text-xs text-slate-400 uppercase tracking-wide leading-tight">{d.label}</span>
                        <span className={`text-sm font-bold font-mono ${c.text} leading-snug`}>{d.value}</span>
                      </div>
                    ))}
                  </div>

                  {sim.nota && (
                    <p className="text-xs text-slate-400 italic mt-2 px-1">📝 {sim.nota}</p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// TOAST SYSTEM
// ═══════════════════════════════════════════════════════════════════════════
const ToastContext = React.createContext ? null : null; // placeholder; we'll use a simple global

function ToastContainer({ toasts }) {
  return (
    <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 flex flex-col items-center gap-2 pointer-events-none">
      {toasts.map((t) => (
        <div key={t.id}
          style={{ animation: "toastIn 0.3s cubic-bezier(.34,1.56,.64,1) forwards" }}
          className={`pointer-events-auto flex items-center gap-3 px-5 py-3 rounded-2xl shadow-xl text-white text-sm font-semibold min-w-[220px] max-w-xs
            ${t.type === "error" ? "bg-red-500" : t.type === "warn" ? "bg-amber-500" : "bg-emerald-500"}`}>
          <span className="text-lg shrink-0">
            {t.type === "error" ? "❌" : t.type === "warn" ? "⚠️" : "✅"}
          </span>
          <span>{t.msg}</span>
        </div>
      ))}
    </div>
  );
}

function useToast() {
  const [toasts, setToasts] = useState([]);
  const push = useCallback((msg, type = "ok") => {
    const id = Date.now() + Math.random();
    setToasts((p) => [...p, { id, msg, type }]);
    setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 3000);
  }, []);
  return { toasts, push };
}

// ═══════════════════════════════════════════════════════════════════════════
// PDF / PRINT EXPORT
// ═══════════════════════════════════════════════════════════════════════════
function exportarPDF(titulo, secciones, subtitulo = "") {
  const fecha = new Date().toLocaleDateString("es-AR", { dateStyle: "long" });
  const hora = new Date().toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" });

  const rows = secciones.map((item) => {
    // Encabezado de grupo
    if (item.grupo) {
      return `<tr><td colspan="2" style="padding:20px 4px 8px;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#2F9D4E">${item.grupo}</td></tr>`;
    }
    // Fila destacada (total, resultado)
    if (item.destacado) {
      return `<tr><td style="padding:13px 16px;color:#163049;font-size:14px;font-weight:800;background:#E9F4EC;border-radius:12px 0 0 12px">${item.label}</td>
              <td style="padding:13px 16px;font-weight:800;font-family:'Space Grotesk',sans-serif;text-align:right;font-size:17px;background:#E9F4EC;border-radius:0 12px 12px 0;color:${item.color || '#1F6E33'}">${item.value}</td></tr>`;
    }
    // Fila normal
    return `<tr><td style="padding:9px 16px;color:#66767B;font-size:13px;font-weight:500;border-bottom:1px solid #F0F3EF">${item.label}</td>
            <td style="padding:9px 16px;font-weight:700;font-family:'Space Grotesk',sans-serif;text-align:right;border-bottom:1px solid #F0F3EF;color:${item.color || '#163049'}">${item.value}</td></tr>`;
  }).join("");

  const html = `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8">
<title>${titulo} — SoyPekun</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=Space+Grotesk:wght@500;600;700&display=swap" rel="stylesheet">
<style>
  * { box-sizing:border-box; }
  body { font-family:'Plus Jakarta Sans','Segoe UI',sans-serif; color:#163049; max-width:760px; margin:0 auto; padding:0 0 40px; background:#fff; }
  .band { background:radial-gradient(130% 140% at 0% 0%, #1E5059 0%, #163D44 55%, #0F2E34 100%); color:#fff; padding:30px 36px 26px; display:flex; align-items:center; justify-content:space-between; gap:20px; }
  .band img { height:52px; object-fit:contain; filter:brightness(0) invert(1); }
  .badge { background:rgba(70,194,102,.18); color:#8FE3A6; font-size:10px; font-weight:800; letter-spacing:.08em; text-transform:uppercase; padding:6px 13px; border-radius:999px; }
  .body { padding:28px 36px 0; }
  .titulo { font-family:'Space Grotesk',sans-serif; font-size:24px; font-weight:700; letter-spacing:-.02em; margin:0 0 5px; color:#163049; }
  .subtitulo { color:#66767B; font-size:14px; font-weight:500; margin:0 0 4px; }
  .fecha { color:#9AA7A0; font-size:12.5px; font-weight:500; }
  table { width:100%; border-collapse:collapse; margin:22px 0 24px; }
  thead th { background:#F4F7F3; padding:11px 16px; text-align:left; font-size:10.5px; text-transform:uppercase; letter-spacing:.06em; color:#9AA7A0; font-weight:800; }
  thead th:first-child { border-radius:10px 0 0 10px; }
  thead th:last-child { border-radius:0 10px 10px 0; }
  .footer { margin:24px 36px 0; border-top:1px solid #E6EBE5; padding-top:14px; font-size:11px; color:#9AA7A0; font-weight:500; display:flex; justify-content:space-between; gap:16px; }
  @media print { body { padding:0; } @page { margin:1.2cm; } .band { -webkit-print-color-adjust:exact; print-color-adjust:exact; } table, .band { -webkit-print-color-adjust:exact; print-color-adjust:exact; } }
</style></head>
<body>
  <div class="band">
    <img src="data:image/png;base64,${LOGO_B64}" alt="SoyPekun"/>
    <span class="badge">Simulador Económico Ganadero</span>
  </div>
  <div class="body">
    <div class="titulo">${titulo}</div>
    ${subtitulo ? `<div class="subtitulo">${subtitulo}</div>` : ""}
    <div class="fecha">Generado el ${fecha} · ${hora} hs</div>
    <table>
      <thead><tr><th>Concepto</th><th style="text-align:right">Valor</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
  <div class="footer">
    <span>Los cálculos son estimativos. Consultá con tu asesor antes de invertir.</span>
    <span>SoyPekun — Gestión Ganadera</span>
  </div>
  <script>window.onload=()=>{ setTimeout(()=>window.print(), 350); }<\/script>
</body></html>`;

  const blob = new Blob([html], { type: "text/html" });
  const url = URL.createObjectURL(blob);
  const w = window.open(url, "_blank");
  if (w) { setTimeout(() => URL.revokeObjectURL(url), 60000); }
}

function BotonExportarPDF({ titulo, secciones, color = "slate", subtitulo = "" }) {
  const colores = {
    slate:   "bg-slate-100 hover:bg-slate-200 text-slate-600 border border-slate-200",
    violet:  "bg-violet-50 hover:bg-violet-100 text-violet-700 border border-violet-200",
    emerald: "bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200",
    sky:     "bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200",
    amber:   "bg-amber-50 hover:bg-amber-100 text-amber-700 border border-amber-200",
  };
  return (
    <button onClick={() => exportarPDF(titulo, secciones, subtitulo)}
      title="Exportar / Imprimir reporte"
      className={`flex items-center gap-2 px-4 py-2.5 rounded-2xl font-bold text-xs transition-all shadow-sm select-none card-hover ${colores[color]}`}>
      🖨️ Exportar PDF
    </button>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// GRÁFICOS — PIE + BAR
// ═══════════════════════════════════════════════════════════════════════════
const PIE_COLORS = ["#10b981","#6366f1","#f59e0b","#ef4444","#8b5cf6","#06b6d4","#f97316"];

function GraficoCostos({ data, titulo }) {
  const filtrado = data.filter((d) => d.value > 0);
  if (filtrado.length === 0) return null;
  const total = filtrado.reduce((s, d) => s + d.value, 0);
  return (
    <div className="rounded-2xl border border-slate-100 bg-white shadow-sm p-4">
      <p className="text-xs font-black uppercase tracking-widest text-slate-400 mb-3">{titulo}</p>
      <ResponsiveContainer width="100%" height={200}>
        <PieChart>
          <Pie data={filtrado} dataKey="value" nameKey="name" cx="50%" cy="50%"
            innerRadius={52} outerRadius={82} paddingAngle={3} strokeWidth={0}>
            {filtrado.map((_, i) => <Cell key={i} fill={PIE_COLORS[i % PIE_COLORS.length]} />)}
          </Pie>
          <RTooltip formatter={(v, n) => [`${((v/total)*100).toFixed(1)}% — ${fmtMoney(v)}`, n]}
            contentStyle={{ borderRadius: "12px", border: "1px solid #e2e8f0", fontSize: "12px" }} />
        </PieChart>
      </ResponsiveContainer>
      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2">
        {filtrado.map((d, i) => (
          <div key={i} className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: PIE_COLORS[i % PIE_COLORS.length] }} />
            <span className="text-xs text-slate-500">{d.name}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function GraficoBarras({ data, titulo, colorA = "#10b981", colorB = "#6366f1" }) {
  if (!data || data.length === 0) return null;
  return (
    <div className="rounded-2xl border border-slate-100 bg-white shadow-sm p-4">
      <p className="text-xs font-black uppercase tracking-widest text-slate-400 mb-3">{titulo}</p>
      <ResponsiveContainer width="100%" height={200}>
        <BarChart data={data} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
          <XAxis dataKey="name" tick={{ fontSize: 11, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
          <YAxis tick={{ fontSize: 10, fill: "#94a3b8" }} axisLine={false} tickLine={false}
            tickFormatter={(v) => v >= 1e6 ? `$${(v/1e6).toFixed(1)}M` : v >= 1000 ? `$${(v/1000).toFixed(0)}k` : `$${v}`} />
          <RTooltip formatter={(v) => fmtMoney(v)}
            contentStyle={{ borderRadius: "12px", border: "1px solid #e2e8f0", fontSize: "12px" }} />
          <Legend wrapperStyle={{ fontSize: "11px", paddingTop: "8px" }} />
          {data[0]?.inversion !== undefined && <Bar dataKey="inversion" name="Inversión / Costo" fill={colorB} radius={[6,6,0,0]} />}
          {data[0]?.ingreso !== undefined && <Bar dataKey="ingreso" name="Ingreso / Ganancia" fill={colorA} radius={[6,6,0,0]} />}
          {data[0]?.margen !== undefined && <Bar dataKey="margen" name="Margen Neto" fill="#f59e0b" radius={[6,6,0,0]} />}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function BotonGuardarSim({ onGuardar, color = "sky", onToast }) {
  const [guardado, setGuardado] = useState(false);
  const handle = () => {
    onGuardar();
    setGuardado(true);
    onToast && onToast("✅ Simulación guardada con éxito");
    setTimeout(() => setGuardado(false), 2000);
  };
  const colores = {
    sky:     "bg-sky-500 hover:bg-sky-600 active:bg-sky-700",
    violet:  "bg-violet-500 hover:bg-violet-600 active:bg-violet-700",
    emerald: "bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800",
  };
  return (
    <button onClick={handle}
      className={`flex items-center gap-2 px-6 py-3 rounded-2xl text-white font-black text-sm transition-all select-none relative overflow-hidden
        ${guardado
          ? "bg-gradient-to-r from-emerald-400 to-teal-500 scale-95 shadow-lg shadow-emerald-200"
          : `${colores[color]} shadow-lg hover:shadow-xl hover:scale-105 active:scale-95`}`}
      style={{transition:"all 0.2s cubic-bezier(0.34,1.56,0.64,1)"}}>
      <span className={`transition-transform ${guardado ? "rotate-12" : ""}`}>
        {guardado ? "✅" : "💾"}
      </span>
      {guardado ? "¡Guardado!" : "Guardar simulación"}
    </button>
  );
}



// ═══════════════════════════════════════════════════════════════════════════
// LOGIN SCREEN — Magic Link passwordless
// ═══════════════════════════════════════════════════════════════════════════
const ACTION_URL = window.location.origin;

// ═══════════════════════════════════════════════════════════════════════════
// MENU CARD
// ═══════════════════════════════════════════════════════════════════════════
function MenuCard({ title, desc, icon, iconAnim, color, onClick, stats }) {
  const themes = {
    green: {
      card: "card-green", strip: "card-strip-green",
      textTitle: "text-white", textDesc: "text-emerald-100", textStat: "text-emerald-200",
      iconWrap: "bg-white/20 backdrop-blur-sm border border-white/30 group-hover:bg-white/30",
      cta: "bg-white/20 hover:bg-white/30 text-white border border-white/40",
      shadow: "hover:shadow-emerald-900/50",
    },
    multi: {
      card: "card-multi", strip: "card-strip-multi",
      textTitle: "text-white", textDesc: "text-purple-100", textStat: "text-purple-200",
      iconWrap: "bg-white/20 backdrop-blur-sm border border-white/30 group-hover:bg-white/30",
      cta: "bg-white/20 hover:bg-white/30 text-white border border-white/40",
      shadow: "hover:shadow-purple-900/50",
    },
    amber: {
      card: "card-amber", strip: "card-strip-amber",
      textTitle: "text-white", textDesc: "text-amber-100", textStat: "text-amber-200",
      iconWrap: "bg-white/20 backdrop-blur-sm border border-white/30 group-hover:bg-white/30",
      cta: "bg-white/20 hover:bg-white/30 text-white border border-white/40",
      shadow: "hover:shadow-amber-900/50",
    },
  };
  const t = themes[color] || themes.green;
  const animClass = iconAnim === "float" ? "card-icon-float" : iconAnim === "spin" ? "card-icon-spin" : "card-icon-bounce";
  return (
    <button onClick={onClick}
      className={`${t.card} rounded-[2rem] overflow-hidden hover:shadow-2xl ${t.shadow} hover:-translate-y-4 hover:scale-[1.02] transition-all duration-300 text-left group w-full relative`}>
      <div className={`h-1.5 w-full ${t.strip}`} />
      <div className="absolute inset-0 pointer-events-none" style={{background:"linear-gradient(135deg,rgba(255,255,255,0.05),transparent)"}} />
      <div className="absolute top-0 right-0 w-40 h-40 rounded-full bg-white/5 -translate-y-16 translate-x-16 pointer-events-none" />
      <div className="relative p-5 md:p-7">
        <div className={`${t.iconWrap} w-12 h-12 md:w-14 md:h-14 rounded-xl flex items-center justify-center mb-3 md:mb-4 transition-all duration-300 shadow-lg ${animClass}`}>
          {icon}
        </div>
        <h3 className={`text-xl md:text-2xl font-black ${t.textTitle} mb-2 tracking-tight leading-tight`}>{title}</h3>
        <p className={`${t.textDesc} font-medium leading-relaxed text-sm mb-3`}>{desc}</p>
        {stats && (
          <div className="flex flex-wrap gap-1.5 mb-4">
            {stats.map((s, i) => (
              <span key={i} className={`text-xs font-bold ${t.textStat} bg-white/10 border border-white/20 px-2.5 py-1 rounded-full`}>{s}</span>
            ))}
          </div>
        )}
        <div className={`${t.cta} inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-black uppercase tracking-widest transition-all duration-200`}>
          <span>Abrir simulador</span>
          <span className="transition-transform group-hover:translate-x-1">→</span>
        </div>
      </div>
    </button>
  );
}

// LOGIN SCREEN — Email + Contraseña
// ═══════════════════════════════════════════════════════════════════════════

// ═══ REDISEÑO 2026 — helpers (fuentes, iconos, Campo, simuladores) ═══
const SANS    = "'Plus Jakarta Sans', system-ui, -apple-system, sans-serif";
const DISPLAY = "'Space Grotesk', 'Plus Jakarta Sans', system-ui, sans-serif";

/* ── Iconos inline (sin dependencias) ─────────────────────────────────── */
const IcoMail = (p) => (
  <svg width={p.s||18} height={p.s||18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="4" width="20" height="16" rx="3"/><path d="m2 7 10 6 10-6"/></svg>
);
const IcoLock = (p) => (
  <svg width={p.s||18} height={p.s||18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
);
const IcoEye = (p) => (
  <svg width={p.s||18} height={p.s||18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
);
const IcoEyeOff = (p) => (
  <svg width={p.s||18} height={p.s||18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
);
const IcoCheck = (p) => (
  <svg width={p.s||14} height={p.s||14} viewBox="0 0 24 24" fill="none" stroke={p.c||"#46C266"} strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
);
const IcoMap = (p) => (
  <svg width={p.s||26} height={p.s||26} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0Z"/><circle cx="12" cy="10" r="3"/></svg>
);
const IcoBars = (p) => (
  <svg width={p.s||26} height={p.s||26} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="6" y1="20" x2="6" y2="14"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="18" y1="20" x2="18" y2="9"/></svg>
);
const IcoTrend = (p) => (
  <svg width={p.s||16} height={p.s||16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
);

/* Campo de input reutilizable con foco verde */
function Campo({ icon, right, ...props }) {
  const [foco, setFoco] = useState(false);
  return (
    <div style={{ position: "relative", marginBottom: 13 }}>
      <span style={{ position: "absolute", left: 15, top: "50%", transform: "translateY(-50%)", color: "#9AA7A0", display: "flex" }}>{icon}</span>
      <input
        {...props}
        onFocus={(e) => { setFoco(true); props.onFocus && props.onFocus(e); }}
        onBlur={(e) => { setFoco(false); props.onBlur && props.onBlur(e); }}
        style={{
          width: "100%", boxSizing: "border-box",
          padding: right ? "14px 44px 14px 44px" : "14px 16px 14px 44px",
          border: "1.5px solid " + (foco ? "#2F9D4E" : "#E1E7E1"),
          borderRadius: 14, fontSize: 15, fontFamily: SANS, color: "#1B2A2E",
          background: "#fff", outline: "none",
          boxShadow: foco ? "0 0 0 4px rgba(47,157,78,.12)" : "none",
          transition: "border-color .15s, box-shadow .15s",
        }}
      />
      {right}
    </div>
  );
}

const SIM_ICONS = {
  poder:    ["M12 1v22", "M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"],
  vientres: ["M5 3h14a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M8 7h8", "M8 11h.01", "M12 11h.01", "M16 11h.01", "M8 15h.01", "M12 15h.01", "M16 15h4"],
  invernada:["M23 6 13.5 15.5 8.5 10.5 1 18", "M17 6h6v6"],
  recria:   ["M12 3v18", "M5 7h14", "m5 7-3 6h6z", "m19 7-3 6h6z", "M8 21h8"],
  chacra:   ["M12 22V8", "M12 8c0-3-3-5-6-5 0 3 3 5 6 5z", "M12 8c0-3 3-5 6-5 0 3-3 5-6 5z", "M12 14c0-3-3-5-6-5 0 3 3 5 6 5z", "M12 14c0-3 3-5 6-5 0 3-3 5-6 5z"],
};
const SimIcon = ({ k }) => (
  <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    {SIM_ICONS[k].map((d, i) => <path key={i} d={d} />)}
  </svg>
);

const SIMULADORES = [
  { id: "poder",        ruta: "poder",        t: "Poder de Compra",  d: "¿Si vendo X, cuántos Y puedo reponer? Triangulación con gastos comerciales.", tags: ["Triangulación", "Relación V/C"], strip: "linear-gradient(90deg,#2F9D4E,#46C266)", ico: "#2F9D4E", icoBg: "#E9F4EC" },
  { id: "vientres",     ruta: "vientres",     t: "Proyecto Vientres",d: "ROI completo de tu rodeo de cría: costos, destete, pastoreo y rentabilidad.",  tags: ["ROI proyectado", "Costo/vientre"], strip: "linear-gradient(90deg,#5B6CF0,#8B5CF6)", ico: "#5B6CF0", icoBg: "#ECEDFD" },
  { id: "invernada",    ruta: "invernada",    t: "Comp. Invernada",  d: "Invernada a campo vs feedlot — encontrá la opción más rentable.",            tags: ["Campo vs Feedlot", "Margen/cab"],  strip: "linear-gradient(90deg,#E8A13A,#F4C152)", ico: "#D9881F", icoBg: "#FBF1DE" },
  { id: "recria",       ruta: "recria-compra",t: "Compra de Recría", d: "Simulá la compra de terneros por lote, costos completos y rentabilidad.",     tags: ["Por lotes", "Margen + ROI"],       strip: "linear-gradient(90deg,#2E8FD6,#46B0E6)", ico: "#2374B5", icoBg: "#E2F0FB" },
  { id: "chacra",       ruta: "chacra",       t: "Chacra Alimento",  d: "¿Producís tu forraje, lo comprás, o hacés renta? Costos de cultivo completos.",tags: ["Costos detallados", "Break-even"], strip: "linear-gradient(90deg,#2F9D4E,#7BC74D)", ico: "#3E8E29", icoBg: "#EAF5E3" },
];


function LoginScreen() {
  const [modo,     setModo]     = useState("login"); // "login" | "register" | "reset"
  const [email,    setEmail]    = useState("");
  const [pass,     setPass]     = useState("");
  const [pass2,    setPass2]    = useState("");
  const [showPass, setShowPass] = useState(false);
  const [estado,   setEstado]   = useState("idle");  // idle | loading | ok | error
  const [errorMsg, setErrorMsg] = useState("");
  const [resetOk,  setResetOk]  = useState(false);

  const resetForm = () => { setErrorMsg(""); setEstado("idle"); setPass(""); setPass2(""); setResetOk(false); };
  const cambiarModo = (m) => { setModo(m); resetForm(); };

  const handleLogin = async () => {
    const em = email.trim().toLowerCase();
    if (!em || !pass) { setErrorMsg("Completá email y contraseña."); setEstado("error"); return; }
    setEstado("loading");
    try {
      await signInWithEmailAndPassword(auth, em, pass);
    } catch (err) {
      const msgs = {
        "auth/user-not-found":     "No existe una cuenta con ese email. Registrate primero.",
        "auth/wrong-password":     "Contraseña incorrecta.",
        "auth/invalid-credential": "Email o contraseña incorrectos.",
        "auth/too-many-requests":  "Demasiados intentos. Esperá unos minutos.",
        "auth/invalid-email":      "Email inválido.",
      };
      setErrorMsg(msgs[err?.code] || `Error: ${err?.code || "desconocido"}`);
      setEstado("error");
    }
  };

  const handleRegistrar = async () => {
    const em = email.trim().toLowerCase();
    if (!em || !pass || !pass2) { setErrorMsg("Completá todos los campos."); setEstado("error"); return; }
    if (pass.length < 6) { setErrorMsg("La contraseña debe tener al menos 6 caracteres."); setEstado("error"); return; }
    if (pass !== pass2) { setErrorMsg("Las contraseñas no coinciden."); setEstado("error"); return; }
    setEstado("loading");
    try {
      await createUserWithEmailAndPassword(auth, em, pass);
    } catch (err) {
      const msgs = {
        "auth/email-already-in-use": "Ya existe una cuenta con ese email. Iniciá sesión.",
        "auth/weak-password":        "Contraseña muy débil. Usá al menos 6 caracteres.",
        "auth/invalid-email":        "Email inválido.",
      };
      setErrorMsg(msgs[err?.code] || `Error: ${err?.code || "desconocido"}`);
      setEstado("error");
    }
  };

  const handleReset = async () => {
    const em = email.trim().toLowerCase();
    if (!em) { setErrorMsg("Ingresá tu email."); setEstado("error"); return; }
    setEstado("loading");
    try {
      await sendPasswordResetEmail(auth, em);
      setResetOk(true); setEstado("ok");
    } catch (err) {
      setErrorMsg("Error al enviar el email. Revisá que el email sea correcto.");
      setEstado("error");
    }
  };

  const handleSubmit = () => {
    if (modo === "login") handleLogin();
    else if (modo === "register") handleRegistrar();
    else handleReset();
  };

  const isLoading = estado === "loading";
  const isErr     = estado === "error";
  const isReg     = modo === "register";
  const isReset   = modo === "reset";

  const titulo = isReset ? "Recuperar contraseña" : isReg ? "Creá tu cuenta" : "Bienvenido de vuelta";
  const subt   = isReset ? "Te mandamos un email para restablecer tu contraseña."
                : isReg  ? "Empezá a gestionar tu campo en minutos."
                         : "Ingresá tus credenciales para acceder.";
  const btnLabel = isLoading
      ? (isReset ? "Enviando…" : isReg ? "Registrando…" : "Ingresando…")
      : (isReset ? "Enviar email  →" : isReg ? "Crear cuenta  →" : "Ingresar  →");

  const tab = (active) => ({
    flex: 1, border: "none", cursor: "pointer", fontFamily: SANS, fontWeight: 700,
    fontSize: 14, padding: 11, borderRadius: 11, transition: "all .18s",
    background: active ? "#fff" : "transparent",
    color: active ? "#163049" : "#7C8A8D",
    boxShadow: active ? "0 2px 8px rgba(22,48,73,.12)" : "none",
  });

  return (
    <div style={{ display: "flex", flexWrap: "wrap", minHeight: "100vh", fontFamily: SANS, background: "#F4F7F3", color: "#1B2A2E" }}>
      {/* Panel marca */}
      <div style={{ flex: "1 1 440px", minHeight: 320, color: "#fff", padding: "clamp(36px,5vw,72px)", display: "flex", flexDirection: "column", justifyContent: "space-between", position: "relative", overflow: "hidden", background: "radial-gradient(130% 130% at 0% 0%, #1E5059 0%, #163D44 48%, #0F2E34 100%)" }}>
        <div style={{ position: "absolute", top: -90, right: -70, width: 280, height: 280, borderRadius: "50%", background: "rgba(47,157,78,.16)" }} />
        <div style={{ position: "absolute", bottom: -120, left: -60, width: 240, height: 240, borderRadius: "50%", background: "rgba(255,255,255,.05)" }} />
        <div style={{ position: "relative", zIndex: 1 }}>
          <img src={`data:image/png;base64,${LOGO_LOGIN_B64}`} alt="SoyPekun" style={{ height: 46, width: "auto", display: "block" }} />
        </div>
        <div style={{ position: "relative", zIndex: 1, maxWidth: 420 }}>
          <h1 style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: "clamp(28px,3.4vw,42px)", lineHeight: 1.08, letterSpacing: "-.02em", margin: "0 0 16px" }}>Tu campo,<br/>claro y al día.</h1>
          <p style={{ fontSize: 16, lineHeight: 1.55, color: "#BCD2D2", fontWeight: 500, margin: "0 0 28px" }}>Stock de hacienda, simuladores de inversión y gestión de pastaje en un solo lugar.</p>
          {["Stock de hacienda en tiempo real", "Simuladores de compra y rentabilidad", "Pastaje, cobros y liquidaciones"].map((t) => (
            <div key={t} style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 13 }}>
              <span style={{ width: 26, height: 26, borderRadius: 8, background: "rgba(47,157,78,.20)", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}><IcoCheck/></span>
              <span style={{ fontSize: 15, color: "#D6E5E4", fontWeight: 500 }}>{t}</span>
            </div>
          ))}
        </div>
        <p style={{ position: "relative", zIndex: 1, fontSize: 12, color: "#7E9698", margin: 0, fontWeight: 500 }}>Los cálculos son estimativos · Consultá con tu asesor</p>
      </div>

      {/* Panel formulario */}
      <div style={{ flex: "1 1 440px", display: "flex", alignItems: "center", justifyContent: "center", padding: "clamp(28px,4vw,56px)" }}>
        <div style={{ width: "100%", maxWidth: 400 }}>
          {!isReset && (
            <div style={{ display: "flex", gap: 4, background: "#ECEFEA", padding: 5, borderRadius: 14, marginBottom: 26 }}>
              <button onClick={() => cambiarModo("login")} style={tab(modo === "login")}>Ingresar</button>
              <button onClick={() => cambiarModo("register")} style={tab(modo === "register")}>Crear cuenta</button>
            </div>
          )}
          <h2 style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 26, letterSpacing: "-.02em", margin: "0 0 6px", color: "#163049" }}>{titulo}</h2>
          <p style={{ fontSize: 14.5, color: "#66767B", margin: "0 0 26px", fontWeight: 500 }}>{subt}</p>

          <Campo
            icon={<IcoMail/>} type="email" placeholder="tu@email.com" value={email} disabled={isLoading}
            onChange={(e) => { setEmail(e.target.value); if (isErr) { setEstado("idle"); setErrorMsg(""); } }}
            onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
          />
          {!isReset && (
            <Campo
              icon={<IcoLock/>} type={showPass ? "text" : "password"} placeholder="Contraseña" value={pass} disabled={isLoading}
              onChange={(e) => { setPass(e.target.value); if (isErr) { setEstado("idle"); setErrorMsg(""); } }}
              onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
              right={<button onClick={() => setShowPass((p) => !p)} tabIndex={-1} style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", color: "#9AA7A0", padding: 6, display: "flex" }}>{showPass ? <IcoEyeOff/> : <IcoEye/>}</button>}
            />
          )}
          {isReg && (
            <Campo
              icon={<IcoLock/>} type={showPass ? "text" : "password"} placeholder="Repetí la contraseña" value={pass2} disabled={isLoading}
              onChange={(e) => { setPass2(e.target.value); if (isErr) { setEstado("idle"); setErrorMsg(""); } }}
              onKeyDown={(e) => e.key === "Enter" && handleSubmit()}
            />
          )}
          {modo === "login" && (
            <div style={{ textAlign: "right", marginBottom: 18 }}>
              <a onClick={() => cambiarModo("reset")} style={{ fontSize: 13, color: "#2F9D4E", fontWeight: 700, textDecoration: "none", cursor: "pointer" }}>¿Olvidaste tu contraseña?</a>
            </div>
          )}

          <button onClick={handleSubmit} disabled={isLoading} style={{ width: "100%", border: "none", cursor: isLoading ? "default" : "pointer", padding: 15, borderRadius: 14, background: "#2F9D4E", color: "#fff", fontWeight: 800, fontSize: 15.5, fontFamily: SANS, boxShadow: "0 8px 22px rgba(47,157,78,.3)", marginTop: 6, opacity: isLoading ? .75 : 1 }}>{btnLabel}</button>

          {isErr && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 16, background: "#FDECEC", border: "1px solid #F6C9C9", color: "#C0392B", padding: "11px 14px", borderRadius: 12, fontSize: 13.5, fontWeight: 600 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#C0392B" strokeWidth="2.5" strokeLinecap="round"><circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/></svg>
              {errorMsg}
            </div>
          )}
          {resetOk && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 16, background: "#E9F4EC", border: "1px solid #CFE7D6", color: "#1F6E33", padding: "11px 14px", borderRadius: 12, fontSize: 13.5, fontWeight: 600 }}>
              <IcoCheck c="#1F6E33" s={16}/> Email enviado a {email}. Revisá tu casilla.
            </div>
          )}
          {isReset && (
            <p style={{ textAlign: "center", marginTop: 18 }}>
              <a onClick={() => cambiarModo("login")} style={{ fontSize: 13.5, color: "#66767B", fontWeight: 700, textDecoration: "none", cursor: "pointer" }}>← Volver a ingresar</a>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// DASHBOARD — Panel de Inicio
// ═══════════════════════════════════════════════════════════════════════════


// ═══════════════════════════════════════════════════════════════════════════
// SIMULADOR MENU — Submenú con los 3 simuladores
// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// TAB — CHACRA: ALIMENTO PROPIO vs COMPRAR vs RENTA  (sistema mixto · engorde)
// Con estructura de costos de producción COMPLETA y editable por cultivo
// (semilla, fertilizantes, agroquímicos, labores, cosecha/picado, etc.).
// Modelado en toneladas de materia seca (MS). Sincronizado con la config global.
// ═══════════════════════════════════════════════════════════════════════════
const CULTIVOS_FORRAJE = {
  maiz_grano:   { label: "Maíz grano",        rinde: 8,  unidad: "t/ha"    },
  maiz_silaje:  { label: "Maíz picado fino",  rinde: 13, unidad: "t MS/ha" },
  sorgo_silaje: { label: "Sorgo picado fino", rinde: 14, unidad: "t MS/ha" },
};
const CULTIVOS_RENTA = {
  soja:       { label: "Soja",       rinde: 3, precio: 455000 },
  maiz_grano: { label: "Maíz grano", rinde: 8, precio: 255500 },
  sorgo:      { label: "Sorgo",      rinde: 5, precio: 275000 },
};

// Plantillas de costos directos por hectárea (cantidad × precio). Todo editable.
// Valores de referencia jun-2026; ajustá a tu zona y a tus proveedores.
const COSTOS_DEF = {
  maiz_grano: [
    { nombre: "Semilla",                       cant: 1,   unidad: "/ha", precio: 180000 },
    { nombre: "Fosfato diamónico (MAP)",       cant: 90,  unidad: "kg",  precio: 1100 },
    { nombre: "Urea",                          cant: 180, unidad: "kg",  precio: 850 },
    { nombre: "Herbicidas (barbecho+pre+post)",cant: 1,   unidad: "/ha", precio: 95000 },
    { nombre: "Insecticida + curasemilla",     cant: 1,   unidad: "/ha", precio: 28000 },
    { nombre: "Labor de siembra",              cant: 1,   unidad: "/ha", precio: 70000 },
    { nombre: "Pulverizaciones",               cant: 3,   unidad: "aplic", precio: 13000 },
    { nombre: "Cosecha",                       cant: 1,   unidad: "/ha", precio: 115000 },
    { nombre: "Seguro + otros",                cant: 1,   unidad: "/ha", precio: 30000 },
  ],
  maiz_silaje: [
    { nombre: "Semilla",                       cant: 1,   unidad: "/ha", precio: 180000 },
    { nombre: "Fosfato diamónico (MAP)",       cant: 90,  unidad: "kg",  precio: 1100 },
    { nombre: "Urea",                          cant: 180, unidad: "kg",  precio: 850 },
    { nombre: "Herbicidas (barbecho+pre+post)",cant: 1,   unidad: "/ha", precio: 95000 },
    { nombre: "Insecticida + curasemilla",     cant: 1,   unidad: "/ha", precio: 28000 },
    { nombre: "Labor de siembra",              cant: 1,   unidad: "/ha", precio: 70000 },
    { nombre: "Pulverizaciones",               cant: 3,   unidad: "aplic", precio: 13000 },
    { nombre: "Picado + confección",           cant: 1,   unidad: "/ha", precio: 300000 },
    { nombre: "Bolsa/silo + lona",             cant: 1,   unidad: "/ha", precio: 40000 },
  ],
  sorgo_silaje: [
    { nombre: "Semilla",                       cant: 1,   unidad: "/ha", precio: 65000 },
    { nombre: "Fosfato diamónico (MAP)",       cant: 60,  unidad: "kg",  precio: 1100 },
    { nombre: "Urea",                          cant: 120, unidad: "kg",  precio: 850 },
    { nombre: "Herbicidas",                    cant: 1,   unidad: "/ha", precio: 75000 },
    { nombre: "Insecticida",                   cant: 1,   unidad: "/ha", precio: 20000 },
    { nombre: "Labor de siembra",              cant: 1,   unidad: "/ha", precio: 60000 },
    { nombre: "Pulverizaciones",               cant: 2,   unidad: "aplic", precio: 13000 },
    { nombre: "Picado + confección",           cant: 1,   unidad: "/ha", precio: 280000 },
    { nombre: "Bolsa/silo",                    cant: 1,   unidad: "/ha", precio: 35000 },
    { nombre: "Otros",                         cant: 1,   unidad: "/ha", precio: 120000 },
  ],
  soja: [
    { nombre: "Semilla + inoculante",          cant: 1,   unidad: "/ha", precio: 90000 },
    { nombre: "Fertilizante arrancador",       cant: 1,   unidad: "/ha", precio: 55000 },
    { nombre: "Herbicidas (glifo+pre+post)",   cant: 1,   unidad: "/ha", precio: 120000 },
    { nombre: "Insecticida + fungicida",       cant: 1,   unidad: "/ha", precio: 42000 },
    { nombre: "Labor de siembra",              cant: 1,   unidad: "/ha", precio: 55000 },
    { nombre: "Pulverizaciones",               cant: 3,   unidad: "aplic", precio: 13000 },
    { nombre: "Cosecha",                       cant: 1,   unidad: "/ha", precio: 52000 },
  ],
  sorgo: [
    { nombre: "Semilla",                       cant: 1,   unidad: "/ha", precio: 65000 },
    { nombre: "Fertilizante",                  cant: 1,   unidad: "/ha", precio: 120000 },
    { nombre: "Herbicidas",                    cant: 1,   unidad: "/ha", precio: 80000 },
    { nombre: "Insecticida",                   cant: 1,   unidad: "/ha", precio: 20000 },
    { nombre: "Labor de siembra",              cant: 1,   unidad: "/ha", precio: 60000 },
    { nombre: "Pulverizaciones",               cant: 2,   unidad: "aplic", precio: 13000 },
    { nombre: "Cosecha",                       cant: 1,   unidad: "/ha", precio: 80000 },
    { nombre: "Otros",                         cant: 1,   unidad: "/ha", precio: 49000 },
  ],
};
const tmplCostos = (id) => (COSTOS_DEF[id] || []).map((l, i) => ({ ...l, id: id + "_" + i + "_" + Math.random().toString(36).slice(2, 7) }));
const sumCostos  = (ls) => ls.reduce((s, l) => s + (Number(l.cant) || 0) * (Number(l.precio) || 0), 0);

// Editor de costos por línea — colapsable, suma sola
function CostEditor({ titulo, lineas, onChange, defaultOpen = true }) {
  const [open, setOpen] = useState(defaultOpen);
  const total = sumCostos(lineas);
  const upd = (i, k, v) => onChange(lineas.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  const del = (i) => onChange(lineas.filter((_, j) => j !== i));
  const add = () => onChange([...lineas, { id: "c_" + Math.random().toString(36).slice(2, 8), nombre: "Nuevo costo", cant: 1, unidad: "/ha", precio: 0 }]);
  const numCls = "w-full px-2 py-1.5 rounded-lg border-2 border-slate-200 text-right font-mono text-slate-700 outline-none bg-white";
  return (
    <div className="rounded-2xl border-2 border-slate-100 bg-white">
      <button onClick={() => setOpen(!open)} className="w-full flex items-center justify-between p-3 active:scale-[0.99] transition-transform">
        <span className="text-sm font-black text-slate-700">{titulo}</span>
        <span className="flex items-center gap-2">
          <span className="text-sm font-black text-emerald-700">{fmtMoney(total)}/ha</span>
          <span className="text-slate-400 text-xs">{open ? "▲" : "▼"}</span>
        </span>
      </button>
      {open && (
        <div className="px-3 pb-3 space-y-2">
          {lineas.map((l, i) => (
            <div key={l.id} className="rounded-xl border border-slate-100 bg-slate-50 p-2.5 space-y-2">
              <div className="flex items-center gap-2">
                <input value={l.nombre} onChange={(e) => upd(i, "nombre", e.target.value)}
                  className="flex-1 min-w-0 bg-transparent font-bold text-sm text-slate-700 outline-none border-b border-slate-200 focus:border-emerald-400 pb-0.5" />
                <button onClick={() => del(i)} className="text-slate-300 hover:text-red-500 font-black px-1 shrink-0">✕</button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="text-[11px] text-slate-400 font-bold block mb-0.5">Cantidad ({l.unidad})</label>
                  <input type="number" inputMode="decimal" value={l.cant}
                    onChange={(e) => upd(i, "cant", e.target.value === "" ? "" : parseFloat(e.target.value))}
                    className={numCls} />
                </div>
                <div>
                  <label className="text-[11px] text-slate-400 font-bold block mb-0.5">Precio $/{l.unidad === "/ha" ? "ha" : l.unidad}</label>
                  <input type="number" inputMode="decimal" value={l.precio}
                    onChange={(e) => upd(i, "precio", e.target.value === "" ? "" : parseFloat(e.target.value))}
                    className={numCls} />
                </div>
              </div>
              <p className="text-right text-xs text-slate-500">= <b className="text-slate-700">{fmtMoney((Number(l.cant) || 0) * (Number(l.precio) || 0))}</b>/ha</p>
            </div>
          ))}
          <div className="flex items-center justify-between pt-1">
            <button onClick={add} className="text-xs font-black text-emerald-600 hover:text-emerald-700 px-2 py-2 rounded-lg border-2 border-dashed border-emerald-200">+ Agregar costo</button>
            <p className="text-sm font-black text-slate-700">Total: <span className="font-mono text-emerald-700">{fmtMoney(total)}</span>/ha</p>
          </div>
        </div>
      )}
    </div>
  );
}

function ChacraAlimento({ onGuardar, onToast, onAgregarAlCampo }) {
  const global = useGlobal();
  const gastos = useGastos();

  const [inp, setInp] = useState({
    cabezas: 100,
    mesesCiclo: 6,
    consumoKgMSdia: 9,
    precioAlimentoComprado: 250000,
    cultivoForraje: "maiz_silaje",
    rindeForraje: CULTIVOS_FORRAJE.maiz_silaje.rinde,
    perdidasPct: 12,
    costosForraje: tmplCostos("maiz_silaje"),
    cultivoRenta: "soja",
    rindeRenta: CULTIVOS_RENTA.soja.rinde,
    precioRenta: CULTIVOS_RENTA.soja.precio,
    gastosComercPct: 12,
    costosRenta: tmplCostos("soja"),
    precioNovilloGordo: (vacaStore.getState().global.precioNovilloInmag ?? 4350),
  });
  const set = (k) => (v) => setInp((p) => ({ ...p, [k]: v }));
  const elegirForraje = (id) => setInp((p) => ({ ...p, cultivoForraje: id, rindeForraje: CULTIVOS_FORRAJE[id].rinde, costosForraje: tmplCostos(id) }));
  const elegirRenta = (id) => setInp((p) => ({ ...p, cultivoRenta: id, rindeRenta: CULTIVOS_RENTA[id].rinde, precioRenta: CULTIVOS_RENTA[id].precio, costosRenta: tmplCostos(id) }));

  const calc = useMemo(() => {
    const dias = inp.mesesCiclo * 30;
    const tonMS = inp.cabezas * inp.consumoKgMSdia * dias / 1000;
    const costoComprar = tonMS * inp.precioAlimentoComprado;
    const costoForrajeHa = sumCostos(inp.costosForraje);
    const costoRentaHa = sumCostos(inp.costosRenta);
    const tonACosechar = inp.perdidasPct < 100 ? tonMS / (1 - inp.perdidasPct / 100) : tonMS;
    const haForraje = inp.rindeForraje > 0 ? tonACosechar / inp.rindeForraje : 0;
    const costoProduccion = haForraje * costoForrajeHa;
    const costoPropioPorTon = tonMS > 0 ? costoProduccion / tonMS : 0;
    const precioNetoRenta = inp.precioRenta * (1 - inp.gastosComercPct / 100);
    const ingresoRenta = haForraje * inp.rindeRenta * precioNetoRenta;
    const costoRentaTotal = haForraje * costoRentaHa;
    const margenRenta = ingresoRenta - costoRentaTotal;
    const netoA = -costoProduccion;
    const netoB = -costoComprar;
    const netoC = margenRenta - costoComprar;
    const ahorro = costoComprar - costoProduccion;
    const oportunidadTierra = margenRenta;
    const convieneProducir = ahorro > margenRenta;
    const ahorroPorCab = inp.cabezas > 0 ? ahorro / inp.cabezas : 0;
    const precioMaizKg = CULTIVOS_RENTA.maiz_grano.precio / 1000;
    const relacionMaizNovillo = precioMaizKg > 0 ? inp.precioNovilloGordo / precioMaizKg : 0;
    const rindeForrajeBE = costoComprar > 0 ? (tonACosechar * costoForrajeHa) / costoComprar : 0;
    const precioCompraBE = costoPropioPorTon;
    const costoInmagRef = inp.cabezas * inp.mesesCiclo * (global.inmagInvernada || 0) * (global.precioNovilloInmag || 0);
    const opciones = [
      { id: "A", nombre: "Forraje propio",  neto: netoA, color: "#16a34a" },
      { id: "B", nombre: "Comprar todo",    neto: netoB, color: "#0891b2" },
      { id: "C", nombre: "Renta + comprar", neto: netoC, color: "#9333ea" },
    ].sort((a, b) => b.neto - a.neto);
    const ganador = opciones[0];
    const segundo = opciones[1];
    const ventaja = ganador.neto - segundo.neto;
    const escenario = (dRinde, dPrecio) => {
      const r  = inp.rindeForraje * (1 + dRinde);
      const ha = r > 0 ? tonACosechar / r : 0;
      const cp = ha * costoForrajeHa;
      const pN = inp.precioRenta * (1 + dPrecio) * (1 - inp.gastosComercPct / 100);
      const mr = ha * inp.rindeRenta * pN - ha * costoRentaHa;
      const nA = -cp, nB = -costoComprar, nC = mr - costoComprar;
      const best = [{ id: "A", n: nA }, { id: "B", n: nB }, { id: "C", n: nC }].sort((a, b) => b.n - a.n)[0];
      return { nA, nB, nC, best: best.id };
    };
    return {
      dias, tonMS, costoComprar, costoForrajeHa, costoRentaHa, tonACosechar, haForraje, costoProduccion, costoPropioPorTon,
      precioNetoRenta, ingresoRenta, costoRentaTotal, margenRenta,
      netoA, netoB, netoC, ahorro, oportunidadTierra, convieneProducir, ahorroPorCab,
      relacionMaizNovillo, rindeForrajeBE, precioCompraBE, costoInmagRef,
      opciones, ganador, segundo, ventaja, escenario,
    };
  }, [inp, global.inmagInvernada, global.precioNovilloInmag]);

  const fLabel = CULTIVOS_FORRAJE[inp.cultivoForraje].label;
  const rLabel = CULTIVOS_RENTA[inp.cultivoRenta].label;
  const nombreCamino = (id) => id === "A" ? "Forraje propio" : id === "B" ? "Comprar todo" : "Renta + comprar";

  const Pill = ({ active, onClick, children }) => (
    <button onClick={onClick}
      className={`px-3 py-2 rounded-xl text-xs font-black border-2 transition-all active:scale-95 ${
        active ? "bg-lime-600 text-white border-lime-600 shadow" : "bg-white text-slate-500 border-slate-200 hover:border-lime-300"}`}>
      {children}
    </button>
  );

  return (
    <div className="space-y-5">
      <div className="rounded-3xl p-5 bg-gradient-to-br from-lime-50 to-emerald-50 border-2 border-lime-100">
        <p className="text-lg font-black text-lime-800 tracking-tight">🌽 Chacra — Alimento propio vs. comprar vs. renta</p>
        <p className="text-xs text-lime-600 mt-1">Cargá el costo de producción completo de cada cultivo (semilla, fertilizantes, agroquímicos, labores, cosecha/picado…) y el módulo arma la cuenta sola.</p>
      </div>

      <div className="rounded-3xl p-5 bg-white border-2 border-slate-100 shadow-sm space-y-3">
        <SectionTitle icon="🐂" color="text-emerald-600">Requerimiento de alimento (engorde)</SectionTitle>
        <p className="text-xs text-slate-400 -mt-1">Se estima con el consumo diario; ajustá cabezas, meses y consumo a tu planteo.</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Cabezas en engorde" value={inp.cabezas} onChange={set("cabezas")} unit="cab" sliderMax={2000} />
          <Field label="Meses del ciclo" value={inp.mesesCiclo} onChange={set("mesesCiclo")} unit="meses" sliderMax={24} />
          <Field label="Consumo diario" value={inp.consumoKgMSdia} onChange={set("consumoKgMSdia")} unit="kg MS/día/cab" step={0.5} sliderMax={20}
            hint="Ración engorde ≈ 8-11 kg MS/día" />
          <Field label="Precio alimento comprado" value={inp.precioAlimentoComprado} onChange={set("precioAlimentoComprado")} unit="$/t MS" step={10000} sliderMax={800000} highlight
            hint={`Comprar todo ≈ ${fmtMoney(calc.costoComprar)}`} />
        </div>
        <div className="rounded-2xl bg-emerald-50 border border-emerald-100 p-3 flex flex-wrap gap-x-6 gap-y-1">
          <span className="text-xs text-emerald-700">Alimento del ciclo: <b>{fmt(calc.tonMS, 1)} t MS</b></span>
          <span className="text-xs text-emerald-700">A cosechar (con mermas): <b>{fmt(calc.tonACosechar, 1)} t</b></span>
        </div>
      </div>

      <div className="rounded-3xl p-5 bg-white border-2 border-slate-100 shadow-sm space-y-3">
        <SectionTitle icon="🌾" color="text-lime-600">Camino A — Producir forraje y darlo</SectionTitle>
        <div className="flex flex-wrap gap-2">
          {Object.keys(CULTIVOS_FORRAJE).map((id) => (
            <Pill key={id} active={inp.cultivoForraje === id} onClick={() => elegirForraje(id)}>{CULTIVOS_FORRAJE[id].label}</Pill>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Rinde del cultivo" value={inp.rindeForraje} onChange={set("rindeForraje")} unit={CULTIVOS_FORRAJE[inp.cultivoForraje].unidad} step={0.5} sliderMax={50} />
          <Field label="Pérdidas / mermas" value={inp.perdidasPct} onChange={set("perdidasPct")} unit="%" sliderMax={30}
            hint="Confección, almacenaje y suministro" />
        </div>
        <CostEditor titulo={`Costos de producción · ${fLabel}`} lineas={inp.costosForraje} onChange={(a) => setInp((p) => ({ ...p, costosForraje: a }))} />
        <div className="rounded-2xl bg-lime-50 border border-lime-100 p-3 grid grid-cols-2 gap-2">
          <span className="text-xs text-lime-700">Costo: <b>{fmtMoney(calc.costoForrajeHa)}/ha</b></span>
          <span className="text-xs text-lime-700">Hectáreas: <b>{fmt(calc.haForraje, 1)} ha</b></span>
          <span className="text-xs text-lime-700">Costo total producción: <b>{fmtMoney(calc.costoProduccion)}</b></span>
          <span className="text-xs text-lime-700">Costo propio: <b>{fmtMoney(calc.costoPropioPorTon)}/t MS</b></span>
        </div>
      </div>

      <div className="rounded-3xl p-5 bg-white border-2 border-slate-100 shadow-sm space-y-3">
        <SectionTitle icon="💵" color="text-purple-600">Camino C — Cultivo de renta y comprar el alimento</SectionTitle>
        <p className="text-xs text-slate-400 -mt-1">Usás esas mismas {fmt(calc.haForraje, 1)} ha para un cultivo de venta y con esa plata comprás el alimento.</p>
        <div className="flex flex-wrap gap-2">
          {Object.keys(CULTIVOS_RENTA).map((id) => (
            <Pill key={id} active={inp.cultivoRenta === id} onClick={() => elegirRenta(id)}>{CULTIVOS_RENTA[id].label}</Pill>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Rinde de renta" value={inp.rindeRenta} onChange={set("rindeRenta")} unit="t/ha" step={0.5} sliderMax={15} />
          <Field label="Precio de venta" value={inp.precioRenta} onChange={set("precioRenta")} unit="$/t" step={5000} sliderMax={1000000}
            hint="Pizarra Rosario (bruto)" />
          <Field label="Gastos comercialización" value={inp.gastosComercPct} onChange={set("gastosComercPct")} unit="%" sliderMax={30}
            hint={`Neto puerta tranquera ≈ ${fmtMoney(calc.precioNetoRenta)}/t`} />
        </div>
        <CostEditor titulo={`Costos de producción · ${rLabel}`} lineas={inp.costosRenta} onChange={(a) => setInp((p) => ({ ...p, costosRenta: a }))} defaultOpen={false} />
        <div className="rounded-2xl bg-purple-50 border border-purple-100 p-3 grid grid-cols-2 gap-2">
          <span className="text-xs text-purple-700">Costo: <b>{fmtMoney(calc.costoRentaHa)}/ha</b></span>
          <span className="text-xs text-purple-700">Ingreso venta: <b>{fmtMoney(calc.ingresoRenta)}</b></span>
          <span className="text-xs text-purple-700 col-span-2">Margen agrícola: <b>{fmtMoney(calc.margenRenta)}</b> en {fmt(calc.haForraje, 1)} ha</span>
        </div>
      </div>

      <div className="rounded-3xl p-5 bg-white border-2 border-slate-100 shadow-sm space-y-3">
        <SectionTitle icon="📊" color="text-sky-600">Referencias de mercado</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Field label="Precio novillo gordo" value={inp.precioNovilloGordo} onChange={set("precioNovilloGordo")} unit="$/kg" sliderMax={10000}
            hint={`Relación maíz/novillo: ${fmt(calc.relacionMaizNovillo, 1)}`} />
        </div>
        <p className="text-[11px] text-slate-400 leading-snug">
          Precios y costos sembrados con referencias de jun 2026 (Rosario): maíz $255.500/t · sorgo $275.000/t · soja $455.000/t. Todos los costos son editables —
          ajustalos a tus proveedores. Tu config de engorde (INMAG) valúa el pasto/mantenimiento aparte (≈ {fmtMoney(calc.costoInmagRef)}); este módulo modela la ración que les agregás.
        </p>
      </div>

      <div className="rounded-3xl p-5 bg-gradient-to-br from-slate-50 to-white border-2 border-slate-100 shadow space-y-4">
        <SectionTitle icon="🏁" color="text-emerald-700">Resultado — ¿qué conviene?</SectionTitle>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {calc.opciones.map((o, i) => (
            <div key={o.id} className="rounded-2xl p-4" style={{ border: i === 0 ? "2px solid #2F9D4E" : "1px solid #E6EBE5", background: "#fff" }}>
              <p className="text-[11px] uppercase tracking-widest font-black" style={{ color: o.color }}>{i === 0 ? "★ Mejor" : `${i + 1}º`}</p>
              <p className="text-sm font-black text-slate-700 mt-0.5">{o.nombre}</p>
              <p className="text-xl font-black mt-1" style={{ fontFamily: "'Space Grotesk','Plus Jakarta Sans',sans-serif", color: o.neto >= 0 ? "#1F8A4C" : "#dc2626" }}>{fmtMoney(o.neto)}</p>
              <p className="text-[11px] text-slate-400 mt-0.5">resultado de caja del ciclo</p>
            </div>
          ))}
        </div>

        <div className=" p-4 flex items-start gap-3" style={{ borderRadius: 16, background: "#E9F4EC", border: "1px solid #CFE7D6" }}>
          <span className="text-2xl shrink-0">🏆</span>
          <div>
            <p className="text-base font-bold" style={{ fontFamily: "'Space Grotesk','Plus Jakarta Sans',sans-serif", color: "#1F6E33", margin: 0 }}>
              Conviene <span style={{ textDecoration: "underline" }}>{calc.ganador.nombre}</span>
              {calc.ganador.id === "A" ? ` (${fLabel.toLowerCase()})` : calc.ganador.id === "C" ? ` con ${rLabel.toLowerCase()}` : ""}.
            </p>
            <p className="text-xs" style={{ color: "#3B6B47", margin: "4px 0 0" }}>
              Le saca <b>{fmtMoney(calc.ventaja)}</b> al segundo ({calc.segundo.nombre}) en el ciclo.
              {" "}Producir forraje {calc.convieneProducir ? "le gana" : "pierde contra"} hacer renta y comprar.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="rounded-2xl bg-white border-2 border-slate-100 p-4">
            <p className="text-[11px] uppercase tracking-widest font-black text-emerald-600">Impacto en el margen del engorde</p>
            <p className="text-sm text-slate-600 mt-1">Producir en vez de comprar {calc.ahorro >= 0 ? "ahorra" : "cuesta"}:</p>
            <p className="text-lg font-mono font-black mt-0.5" style={{ color: calc.ahorro >= 0 ? "#16a34a" : "#dc2626" }}>{fmtMoney(calc.ahorro)}</p>
            <p className="text-xs text-slate-400">≈ {fmtMoney(calc.ahorroPorCab)}/cabeza de mejor margen</p>
          </div>
          <div className="rounded-2xl bg-white border-2 border-slate-100 p-4">
            <p className="text-[11px] uppercase tracking-widest font-black text-amber-600">Break-even (punto de equilibrio)</p>
            <p className="text-xs text-slate-600 mt-1">Producir empata con comprar a un rinde de <b>{fmt(calc.rindeForrajeBE, 1)} {CULTIVOS_FORRAJE[inp.cultivoForraje].unidad}</b>.</p>
            <p className="text-xs text-slate-600 mt-1">Si el alimento comprado cuesta más de <b>{fmtMoney(calc.precioCompraBE)}/t</b>, conviene producirlo.</p>
            <p className="text-xs text-slate-600 mt-1">Costo de oportunidad de la tierra (renta resignada): <b>{fmtMoney(calc.oportunidadTierra)}</b>.</p>
          </div>
        </div>

        <div className="rounded-2xl bg-white border-2 border-slate-100 p-4 overflow-x-auto">
          <p className="text-[11px] uppercase tracking-widest font-black text-slate-500 mb-2">Sensibilidad ±15% (rinde forraje · precio renta)</p>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-400 text-left">
                <th className="py-1 pr-2">Escenario</th>
                <th className="py-1 px-2 text-right">A · Propio</th>
                <th className="py-1 px-2 text-right">C · Renta+compra</th>
                <th className="py-1 pl-2">Gana</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {[
                { l: "Rinde −15%", d: [-0.15, 0] },
                { l: "Base",       d: [0, 0] },
                { l: "Rinde +15%", d: [0.15, 0] },
                { l: "Renta +15%", d: [0, 0.15] },
                { l: "Renta −15%", d: [0, -0.15] },
              ].map((e, i) => {
                const s = calc.escenario(e.d[0], e.d[1]);
                return (
                  <tr key={i} className="border-t border-slate-100">
                    <td className="py-1.5 pr-2 font-sans text-slate-500">{e.l}</td>
                    <td className="py-1.5 px-2 text-right" style={{ color: s.nA >= s.nC ? "#16a34a" : "#64748b" }}>{fmtMoney(s.nA)}</td>
                    <td className="py-1.5 px-2 text-right" style={{ color: s.nC > s.nA ? "#9333ea" : "#64748b" }}>{fmtMoney(s.nC)}</td>
                    <td className="py-1.5 pl-2 font-sans font-black">{nombreCamino(s.best)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {onAgregarAlCampo && (
        <button onClick={() => onAgregarAlCampo({ categoria: "novillos", cantidad: inp.cabezas })}
          className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-black text-sm px-3 py-3 rounded-2xl transition-all active:scale-95">
          + Agregar {fmt(inp.cabezas)} cab de engorde a Mi Campo
        </button>
      )}

      <BotonGuardarSim color="lime" onToast={onToast} onGuardar={() => onGuardar({
        tab: "chacra",
        nombre: `Chacra: ${calc.ganador.nombre} · ${fmt(calc.haForraje, 1)} ha · ${fmt(inp.cabezas)} cab`,
        kpiLabel: "Mejor opción",
        kpiValue: calc.ganador.nombre,
        params: [
          { label: "Cabezas engorde", value: `${fmt(inp.cabezas)} cab` },
          { label: "Meses ciclo", value: `${fmt(inp.mesesCiclo)} meses` },
          { label: "Consumo", value: `${fmt(inp.consumoKgMSdia, 1)} kg MS/día/cab` },
          { label: "Precio alimento comprado", value: `$${fmt(inp.precioAlimentoComprado)}/t MS` },
          { label: "Forraje", value: `${fLabel} · ${fmt(inp.rindeForraje, 1)} ${CULTIVOS_FORRAJE[inp.cultivoForraje].unidad}` },
          { label: "Costo forraje", value: `${fmtMoney(calc.costoForrajeHa)}/ha` },
          { label: "Cultivo de renta", value: `${rLabel} · ${fmt(inp.rindeRenta, 1)} t/ha @ $${fmt(inp.precioRenta)}/t` },
          { label: "Costo renta", value: `${fmtMoney(calc.costoRentaHa)}/ha` },
        ],
        detalle: [
          { label: "Alimento del ciclo", value: `${fmt(calc.tonMS, 1)} t MS` },
          { label: "Hectáreas necesarias", value: `${fmt(calc.haForraje, 1)} ha` },
          { label: "A · Costo producir forraje", value: fmtMoney(calc.costoProduccion) },
          { label: "B · Costo comprar todo", value: fmtMoney(calc.costoComprar) },
          { label: "C · Margen renta − compra", value: fmtMoney(calc.netoC) },
          { label: "Ahorro producir vs comprar", value: fmtMoney(calc.ahorro) },
          { label: "Costo oportunidad tierra", value: fmtMoney(calc.oportunidadTierra) },
          { label: "Mejor camino", value: `${calc.ganador.nombre} (${fmtMoney(calc.ganador.neto)})` },
          { label: "Ventaja sobre el 2º", value: fmtMoney(calc.ventaja) },
          { label: "Costo propio del alimento", value: `${fmtMoney(calc.costoPropioPorTon)}/t MS` },
          { label: "Relación maíz/novillo", value: fmt(calc.relacionMaizNovillo, 1) },
        ],
      })} />
    </div>
  );
}

function SimuladorMenu({ onVolver, onNavigate, simulaciones = [], syncData }) {
  const chip = {
    fontSize: 11.5, fontWeight: 700, color: "#5A6B6E", background: "#F1F4F0",
    border: "1px solid #E6EBE5", padding: "4px 10px", borderRadius: 999,
  };
  const card = {
    background: "#fff", border: "1px solid #E6EBE5", borderRadius: 22, overflow: "hidden",
    boxShadow: "0 1px 2px rgba(22,48,73,.04)", transition: "transform .2s, box-shadow .2s",
    cursor: "pointer", textAlign: "left", width: "100%", padding: 0, fontFamily: SANS,
  };
  const hov = (e, on) => {
    e.currentTarget.style.transform = on ? "translateY(-4px)" : "none";
    e.currentTarget.style.boxShadow = on ? "0 16px 34px rgba(22,48,73,.12)" : "0 1px 2px rgba(22,48,73,.04)";
  };

  return (
    <div style={{ minHeight: "100vh", background: "#F4F7F3", fontFamily: SANS, color: "#1B2A2E" }}>
      {/* Header */}
      <div style={{ background: "#fff", borderBottom: "1px solid #E6EBE5", position: "sticky", top: 0, zIndex: 10 }}>
        <div style={{ maxWidth: 1060, margin: "0 auto", padding: "14px clamp(20px,4vw,32px)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
          <button onClick={onVolver} style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "#163049", border: "none", cursor: "pointer", color: "#fff", fontWeight: 800, fontSize: 13, fontFamily: SANS, padding: "10px 16px", borderRadius: 12 }}>
            <span style={{ fontSize: 16 }}>←</span> Volver
          </button>
          <img src={`data:image/png;base64,${LOGO_B64}`} alt="SoyPekun" style={{ height: 30, width: "auto" }} />
          <span style={{ fontSize: 11, fontWeight: 800, color: "#2F9D4E", background: "#E9F4EC", padding: "7px 13px", borderRadius: 999, letterSpacing: ".04em" }}>SIMULADOR</span>
        </div>
      </div>

      <div style={{ maxWidth: 1060, margin: "0 auto", padding: "clamp(28px,4vw,44px) clamp(20px,4vw,32px) 60px" }}>
        {syncData && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 24, background: "#E9F4EC", border: "1px solid #CFE7D6", padding: "12px 18px", borderRadius: 14 }}>
            <span style={{ width: 30, height: 30, borderRadius: 9, background: "#2F9D4E", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M21 12a9 9 0 1 1-6.2-8.6"/><polyline points="21 4 21 10 15 10"/></svg>
            </span>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: "#1F6E33" }}>
              Datos sincronizados desde Mi Campo — <strong style={{ fontWeight: 800 }}>{syncData.cantidad} vientres · {syncData.pctDestete}% destete</strong>
            </span>
          </div>
        )}

        <h1 style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: "clamp(24px,3vw,32px)", letterSpacing: "-.02em", margin: "0 0 4px", color: "#163049" }}>Elegí el simulador</h1>
        <p style={{ fontSize: 15, color: "#66767B", margin: "0 0 28px", fontWeight: 500 }}>Cinco herramientas para proyectar tu inversión.</p>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(286px,1fr))", gap: 18 }}>
          {SIMULADORES.map((s) => (
            <button key={s.id} onClick={() => onNavigate(s.ruta)} style={card}
              onMouseEnter={(e) => hov(e, true)} onMouseLeave={(e) => hov(e, false)}>
              <div style={{ height: 6, background: s.strip }} />
              <div style={{ padding: 22 }}>
                <span style={{ width: 50, height: 50, borderRadius: 15, background: s.icoBg, color: s.ico, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 15 }}><SimIcon k={s.id} /></span>
                <h3 style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 19, letterSpacing: "-.01em", margin: "0 0 7px", color: "#163049" }}>{s.t}</h3>
                <p style={{ fontSize: 13.5, lineHeight: 1.5, color: "#66767B", margin: "0 0 15px", fontWeight: 500, minHeight: 60 }}>{s.d}</p>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {s.tags.map((tag) => <span key={tag} style={chip}>{tag}</span>)}
                </div>
              </div>
            </button>
          ))}
        </div>

        <p style={{ textAlign: "center", fontSize: 12, color: "#9AA7A0", margin: "34px 0 0", fontWeight: 500 }}>Los cálculos son estimativos · Consultá con tu asesor antes de invertir</p>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// MI CAMPO — Gestión del establecimiento
// ═══════════════════════════════════════════════════════════════════════════
// ── SaveUndoBar — barra de guardar/deshacer para cada sección ────────────────
function SaveUndoBar({ onGuardar, onDeshacer, modificado }) {
  const [guardando, setGuardando] = useState(false);
  const [ok,        setOk]        = useState(false);

  const handleGuardar = async () => {
    setGuardando(true);
    try { await onGuardar(); setOk(true); setTimeout(() => setOk(false), 2000); }
    catch(e) { console.error(e); }
    finally { setGuardando(false); }
  };

  return (
    <div className={`flex items-center gap-2 p-3 rounded-2xl border-2 transition-all ${modificado ? "bg-amber-50 border-amber-200" : "bg-slate-50 border-slate-200"}`}>
      <span className={`text-xs font-bold flex-1 ${modificado ? "text-amber-700" : "text-slate-400"}`}>
        {modificado ? "⚠ Cambios sin guardar" : "✓ Sin cambios pendientes"}
      </span>
      <button onClick={onDeshacer} disabled={!modificado}
        className={`text-xs font-black px-3 py-1.5 rounded-xl border-2 transition-all active:scale-95 ${modificado ? "border-slate-300 text-slate-600 hover:bg-slate-100 cursor-pointer" : "border-slate-200 text-slate-300 cursor-not-allowed"}`}>
        ↩ Deshacer
      </button>
      <button onClick={handleGuardar} disabled={guardando}
        className={`text-xs font-black px-3 py-1.5 rounded-xl border-2 transition-all active:scale-95 ${ok ? "bg-emerald-500 border-emerald-500 text-white" : "bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-700"}`}>
        {guardando ? "⟳" : ok ? "✅ Guardado" : "☁ Guardar"}
      </button>
    </div>
  );
}


function EditField({ label, value, onChange, step = 1, prefix = "", suffix = "", hint = "", usdVal = null, minVal = 0 }) {
  const [inputStr, setInputStr] = useState(null);
  const decFn = useCallback(() => { onChange(Math.max(minVal, Math.round((value - step) * 100) / 100)); setInputStr(null); }, [value, step, minVal, onChange]);
  const incFn = useCallback(() => { onChange(Math.round((value + step) * 100) / 100); setInputStr(null); }, [value, step, onChange]);
  const decLP = useLongPress(decFn, 180);
  const incLP = useLongPress(incFn, 180);
  const handleChange = (e) => {
    const raw = e.target.value;
    setInputStr(raw);
    if (raw === "" || raw === "-") return;
    const n = parseFloat(raw);
    if (!isNaN(n)) onChange(Math.max(minVal, Math.round(n * 100) / 100));
  };
  const handleBlur = () => {
    if (inputStr === "" || inputStr === null) onChange(minVal);
    setInputStr(null);
  };
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-xs text-slate-500 font-semibold">{label}</span>
        <div className="flex items-center gap-1.5">
          {usdVal && <span className="text-xs text-emerald-600 font-semibold">{usdVal}</span>}
          {value !== minVal && (
            <button onClick={() => { onChange(minVal); setInputStr(null); }}
              className="text-xs text-slate-400 hover:text-red-500 font-black px-1.5 py-0.5 rounded-md hover:bg-red-50 transition-all"
              title="Poner en 0">×0</button>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1.5">
        <button {...decLP}
          className="w-9 h-9 rounded-xl bg-slate-800 hover:bg-slate-900 text-white font-black text-base flex items-center justify-center shrink-0 active:scale-95 transition-all touch-manipulation select-none">−</button>
        <div className="flex-1 relative">
          <span className="absolute left-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none">{prefix}</span>
          <input
            type="number" step={step} min={minVal}
            value={inputStr !== null ? inputStr : value}
            onChange={handleChange}
            onBlur={handleBlur}
            onFocus={e => { setInputStr(String(value)); e.target.select(); }}
            className="w-full bg-slate-50 border-2 border-slate-200 rounded-xl py-1.5 text-center font-mono font-black text-base text-slate-800 focus:outline-none focus:border-emerald-400 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
          />
          <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none">{suffix}</span>
        </div>
        <button {...incLP}
          className="w-9 h-9 rounded-xl bg-slate-800 hover:bg-slate-900 text-white font-black text-base flex items-center justify-center shrink-0 active:scale-95 transition-all touch-manipulation select-none">+</button>
      </div>
      {hint && <p className="text-xs text-slate-400 italic">{hint}</p>}
    </div>
  );
}

// ── VistaMovimientos — componente de nivel superior para evitar hooks en IIFE ──
function makeActs(p) {
  const { ingresoCria, ingresoRecria, ingresoTerm, sanidadCria, sanidadRec, sanidadTerm, margenCria, margenRec, margenTerm, costoReposicionTotal, costoReposicionExterna, costoReposicionPropia, cabCompradasRecria, pesoEntradaRecria, precioCompraRecria, cabPropiaRecria, cabCria, cabRec, cabTerm, cabDestetados, pesoDestete2, precioInvKg, cabRecriaSale, pesoRecria, precioNovKg, precioNovInvKg, cabTermSale, pesoTerm, sanidadPorCabAnio, ingresoPastaje, kgPastaje, cabPastaje, ingresoExport, costoExport, margenExport, hiltonIngresoPesos, hiltonCostoTotal, hiltonIngresoUSD, cabHilton, ue481IngresoPesos, ue481CostoTotal, ue481IngresoUSD, cabUE481, dolarExp, retencionPct, terminacionDatos, fmt, fmtMoney } = p;
  const loc = (n) => (n||0).toLocaleString("es-AR");
  const feedlotCosto = (terminacionDatos?.novillosFeedlot||0)*((terminacionDatos?.costoComidaDia||0)+(terminacionDatos?.costoHoteleriaDia||0))*365;
  const base = [
    { id: "cria", label: "\uD83D\uDC04 Cría", cab: cabCria, color: "emerald", ingreso: ingresoCria, costo: sanidadCria, margen: margenCria,
      desglose: [
        { label: "Ingresos", tipo: "header" },
        { label: "Terneros destetados", valor: cabDestetados+" cab x "+pesoDestete2+" kg x $"+loc(precioInvKg)+"/kg", total: ingresoCria, positivo: true },
        { label: "Costos directos", tipo: "header" },
        { label: "Sanidad y nutricion", valor: cabCria+" cab x $"+loc(sanidadPorCabAnio||40000)+"/ano", total: -sanidadCria, positivo: false },
      ],
    },
    { id: "recria", label: "\uD83D\uDC02 Recría", cab: cabRec, color: "blue", ingreso: ingresoRecria, costo: costoReposicionTotal + sanidadRec, margen: margenRec,
      desglose: [
        { label: "Ingresos", tipo: "header" },
        { label: "Novillos invernada vendidos", valor: cabRecriaSale+" cab x "+pesoRecria+" kg x $"+loc(precioNovInvKg)+"/kg", total: ingresoRecria, positivo: true },
        { label: "Costos directos", tipo: "header" },
        ...(cabCompradasRecria ? [{ label: "Compra terneros externos", valor: cabCompradasRecria+" cab x "+pesoEntradaRecria+" kg x $"+loc(precioCompraRecria)+"/kg", total: -costoReposicionExterna, positivo: false }] : []),
        ...(cabPropiaRecria ? [{ label: "Terneros propios (costo oportunidad)", valor: cabPropiaRecria+" cab x "+pesoDestete2+" kg x $"+loc(precioInvKg)+"/kg", total: -costoReposicionPropia, positivo: false }] : []),
        { label: "Sanidad y nutricion", valor: cabRec+" cab x $"+loc(sanidadPorCabAnio||40000)+"/ano", total: -sanidadRec, positivo: false },
      ],
    },
    { id: "term", label: "\uD83E\uDD69 Terminación", cab: cabTerm, color: "amber", ingreso: ingresoTerm, costo: feedlotCosto + sanidadTerm, margen: margenTerm,
      desglose: [
        { label: "Ingresos", tipo: "header" },
        { label: "Novillos gordo", valor: cabTermSale+" cab x "+pesoTerm+" kg x $"+loc(precioNovKg)+"/kg", total: ingresoTerm, positivo: true },
        { label: "Costos directos", tipo: "header" },
        { label: "Feedlot / hoteleria", valor: (terminacionDatos?.novillosFeedlot||0)+" cab x 365 dias", total: -feedlotCosto, positivo: false },
        { label: "Sanidad y nutricion", valor: cabTerm+" cab x $"+loc(sanidadPorCabAnio||40000)+"/ano", total: -sanidadTerm, positivo: false },
      ],
    },
    { id: "pastaje", label: "\uD83E\uDD1D Pastaje", cab: cabPastaje, color: "teal", ingreso: ingresoPastaje, costo: 0, margen: ingresoPastaje,
      desglose: [
        { label: "Ingresos", tipo: "header" },
        { label: "Cobros periodo", valor: fmt(Math.round(kgPastaje))+" kg nov devengados", total: ingresoPastaje, positivo: true },
        { label: "Costos directos", tipo: "header" },
        { label: "Sin costo directo adicional", valor: "Usa infraestructura de estructura", total: 0, positivo: false },
      ],
    },
  ];
  if (cabHilton || cabUE481) {
    const des = [];
    if (cabHilton) {
      des.push({ label: "Cuota Hilton", tipo: "header" });
      des.push({ label: cabHilton+" novillos pasto", valor: "U$S "+fmt(Math.round(hiltonIngresoUSD))+" x $"+loc(dolarExp||1395)+" (s/ret "+(retencionPct??5)+"%)", total: hiltonIngresoPesos, positivo: true });
      des.push({ label: "Costos Hilton", valor: "Pasto + cert. SENASA", total: -hiltonCostoTotal, positivo: false });
    }
    if (cabUE481) {
      des.push({ label: "Cuota 481 UE", tipo: "header" });
      des.push({ label: cabUE481+" novillos feedlot", valor: "U$S "+fmt(Math.round(ue481IngresoUSD))+" x $"+loc(dolarExp||1395)+" (s/ret "+(retencionPct??5)+"%)", total: ue481IngresoPesos, positivo: true });
      des.push({ label: "Racion + hoteleria + cert.", valor: "100+ dias feedlot", total: -ue481CostoTotal, positivo: false });
    }
    base.push({ id: "export", label: "\uD83C\uDF0E Exportación", cab: cabHilton+cabUE481, color: "purple", ingreso: ingresoExport, costo: costoExport, margen: margenExport, desglose: des });
  }
  return base;
}

function MargenActividad(p) {
  const { margenTotal, margenNeto, margenNetoReal, costoEstructuraAnual, amortTotal, ebitda, ebit, iibbEstimado, inmobiliario, tasas, gananciasEstimado, impuestosTotal, costoOportunidadAnual, gastoComercial, costoTierraAnual, pctComercial, alquilerKgHa, dolar, hectareas, fmtMoney } = p;
  const [expandedAct, setExpandedAct] = React.useState(null);
  const fmt = (n) => Math.round(n).toLocaleString("es-AR");
  const usdV = (v) => dolar ? ("U$S "+fmt(Math.round(v/dolar))) : "";
  const acts = makeActs({ ...p, fmt, fmtMoney });

  const colorMap = {
    emerald: { bg: "bg-emerald-50", border: "border-emerald-200", text: "text-emerald-700", hdr: "bg-emerald-100" },
    blue:    { bg: "bg-blue-50",    border: "border-blue-200",    text: "text-blue-700",    hdr: "bg-blue-100"    },
    amber:   { bg: "bg-amber-50",   border: "border-amber-200",   text: "text-amber-700",   hdr: "bg-amber-100"   },
    teal:    { bg: "bg-teal-50",    border: "border-teal-200",    text: "text-teal-700",    hdr: "bg-teal-100"    },
    purple:  { bg: "bg-purple-50",  border: "border-purple-200",  text: "text-purple-700",  hdr: "bg-purple-100"  },
  };

  const cascada = [
    { label: "Margen bruto total",           val: margenTotal,            sub: "Ingresos menos costos directos de cada actividad",                     color: margenTotal >= 0 ? "text-emerald-700" : "text-red-600",    bg: "bg-white",        sep: false },
    { label: "Menos costos de estructura",   val: -costoEstructuraAnual,  sub: "Empleados, maquinaria, rolado, viajes",                                color: "text-red-600",                                             bg: "bg-slate-50",     sep: false },
    { label: "Menos comercialización",        val: -(gastoComercial||0),    sub: "Comisión + flete + guías ("+(pctComercial??4)+"% de ventas)" },
    { label: "= EBITDA",                     val: ebitda,                 sub: "Margen antes de amortizaciones e impuestos",                           color: ebitda >= 0 ? "text-emerald-700" : "text-red-600",         bg: "bg-slate-100",    sep: true  },
    { label: "Menos amortizaciones",         val: -amortTotal,            sub: "Mejoras, hacienda reproductora, maquinaria",                           color: "text-red-600",                                             bg: "bg-slate-50",     sep: false },
    { label: "= EBIT",                       val: ebit,                   sub: "Resultado operativo antes de impuestos",                               color: ebit >= 0 ? "text-blue-700" : "text-red-600",              bg: "bg-blue-50",      sep: true  },
    { label: "Menos impuestos estimados",    val: -impuestosTotal,        sub: "IIBB "+fmtMoney(iibbEstimado)+" | Ganancias "+fmtMoney(gananciasEstimado)+" | Otros "+fmtMoney(inmobiliario+tasas), color: "text-red-600", bg: "bg-slate-50", sep: false },
    { label: "= Margen neto",                val: margenNeto,             sub: "Resultado neto despues de impuestos",                                  color: margenNeto >= 0 ? "text-emerald-700" : "text-red-600",     bg: "bg-emerald-50",   sep: true  },
    { label: "Menos costo de oportunidad",   val: -costoOportunidadAnual, sub: "Capital inmovilizado x 5% USD vs alternativa financiera",              color: "text-orange-600",                                         bg: "bg-orange-50",    sep: false },
    { label: "Menos alquiler tierra",        val: -(costoTierraAnual||0),  sub: "Costo oportunidad de la tierra ("+(alquilerKgHa||0)+" kg nov/ha/año)" },
    { label: "= Rentabilidad economica real",val: margenNetoReal,         sub: "La ganaderia gana mas que una alternativa financiera?",                color: margenNetoReal >= 0 ? "text-emerald-800" : "text-red-700", bg: margenNetoReal >= 0 ? "bg-emerald-100" : "bg-red-50", sep: true },
  ];

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-3xl overflow-hidden" style={{ border:"1px solid #E6EBE5", boxShadow:"0 1px 2px rgba(22,48,73,.04)" }}>
        <div className="h-1.5" style={{ background:"linear-gradient(90deg,#163D44,#1E5059)" }} />
        <div className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-[11px] font-extrabold uppercase tracking-widest text-slate-400">Margen bruto por actividad</p>
              <p className="text-xs text-slate-400 mt-0.5">Ingresos menos costos directos - sin estructura ni impuestos</p>
            </div>
            <div className="text-right">
              <span className="text-lg font-black" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif", color: margenTotal >= 0 ? "#1F8A4C" : "#dc2626" }}>{fmtMoney(margenTotal)}</span>
              {dolar ? <p className="text-xs font-bold text-blue-600">{"U$S "+fmt(Math.round(margenTotal/dolar))}</p> : null}
            </div>
          </div>

          {/* ── Resumen USD/pesos ──────────────────────────────────────────── */}
          {dolar ? (
            <div className="bg-blue-50 border-2 border-blue-200 rounded-2xl p-3">
              <p className="text-xs font-black text-blue-700 mb-2">💵 Resumen en USD (dólar oficial ${fmt(Math.round(dolar))})</p>
              <div className="grid grid-cols-2 gap-2">
                {[
                  { label: "Margen bruto",   val: margenTotal,     color: margenTotal >= 0 ? "text-emerald-700" : "text-red-600" },
                  { label: "EBITDA",         val: ebitda,          color: ebitda >= 0 ? "text-emerald-700" : "text-red-600" },
                  { label: "Margen neto",    val: margenNeto,      color: margenNeto >= 0 ? "text-emerald-700" : "text-red-600" },
                  { label: "Rentab. real",   val: margenNetoReal,  color: margenNetoReal >= 0 ? "text-emerald-700" : "text-red-600" },
                  { label: "Margen/ha",      val: hectareas ? margenTotal / hectareas : 0, color: "text-blue-700", isPerHa: true },
                  { label: "Neto/ha",        val: hectareas ? margenNeto  / hectareas : 0, color: "text-blue-700", isPerHa: true },
                ].map((k) => (
                  <div key={k.label} className="bg-white rounded-xl px-3 py-2 flex justify-between items-center">
                    <span className="text-xs text-slate-500">{k.label}</span>
                    <span className={"font-mono font-black text-sm " + k.color}>
                      {"U$S " + fmt(Math.round(dolar ? k.val / dolar : 0)) + (k.isPerHa ? "/ha" : "")}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          <div className="space-y-2.5">
            {acts.map((act) => {
              const pos = act.margen >= 0;
              const expanded = expandedAct === act.id;
              const c = colorMap[act.color] || colorMap.emerald;
              return (
                <div key={act.id} className={`rounded-2xl border-2 overflow-hidden ${pos ? c.bg+" "+c.border : "bg-red-50 border-red-200"}`}>
                  <button className="w-full p-3.5 text-left" onClick={() => setExpandedAct(expanded ? null : act.id)}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className={pos ? "text-sm font-black "+c.text : "text-sm font-black text-red-700"}>{act.label}</span>
                        <span className="text-xs text-slate-400">{act.cab} cab</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="text-right">
                          <p className={pos ? "font-mono font-black text-base "+c.text : "font-mono font-black text-base text-red-600"}>{fmtMoney(act.margen)}</p>
                          {dolar && act.margen ? <p className="text-xs font-bold text-blue-600">{usdV(act.margen)}</p> : null}
                        </div>
                        <span className="text-slate-400 text-sm">{expanded ? "v" : ">"}</span>
                      </div>
                    </div>
                    {!expanded && (
                      <div className="flex gap-3 mt-1 text-xs text-slate-500">
                        <span className="text-emerald-600">{"+" + fmtMoney(act.ingreso)}</span>
                        <span className="text-red-500">{"-" + fmtMoney(Math.max(0, act.ingreso - act.margen))}</span>
                      </div>
                    )}
                  </button>
                  {expanded && (
                    <div className="px-3.5 pb-3.5 space-y-0.5 border-t border-slate-200">
                      {act.desglose.map((item, j) => {
                        if (item.tipo === "header") return (
                          <p key={j} className={"text-xs font-black uppercase tracking-widest mt-3 mb-1 px-2 py-1 rounded-lg "+c.hdr+" "+c.text}>{item.label}</p>
                        );
                        return (
                          <div key={j} className="flex items-start justify-between gap-2 py-1.5 border-b border-slate-100 last:border-0">
                            <div className="flex-1">
                              <p className="text-xs font-semibold text-slate-700">{item.label}</p>
                              {item.valor ? <p className="text-xs text-slate-400">{item.valor}</p> : null}
                            </div>
                            <div className="text-right shrink-0">
                              <span className={item.positivo ? "font-mono font-black text-sm text-emerald-700" : "font-mono font-black text-sm text-red-600"}>
                                {item.total !== 0 ? (item.positivo ? "+" : "-")+fmtMoney(Math.abs(item.total || 0)) : "—"}
                              </span>
                              {dolar && item.total !== 0 ? <p className="text-xs font-bold text-blue-600">{usdV(Math.abs(item.total || 0))}</p> : null}
                            </div>
                          </div>
                        );
                      })}
                      <div className={"mt-2 pt-2 border-t-2 border-slate-300 flex justify-between items-center px-2 py-1.5 rounded-xl "+(pos ? c.bg : "bg-red-50")}>
                        <span className="text-xs font-black uppercase tracking-wider text-slate-600">Margen bruto</span>
                        <div className="text-right">
                          <p className={pos ? "font-mono font-black text-lg "+c.text : "font-mono font-black text-lg text-red-600"}>{fmtMoney(act.margen)}</p>
                          {dolar ? <p className="text-xs text-slate-400">{usdV(act.margen)}</p> : null}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="bg-white rounded-3xl overflow-hidden" style={{ border:"1px solid #E6EBE5", boxShadow:"0 1px 2px rgba(22,48,73,.04)" }}>
        <div className="h-1.5" style={{ background:"linear-gradient(90deg,#5B6CF0,#8B5CF6)" }} />
        <div className="p-5 space-y-1">
          <p className="text-[11px] font-extrabold uppercase tracking-widest text-slate-400 mb-4">📉 Cascada economica</p>
          {cascada.map((row, i) => (
            <div key={i} className={"rounded-xl px-4 py-3 "+row.bg+(row.sep ? " border-t-2 border-slate-300 mt-2" : "")}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex-1">
                  <p className="text-sm font-black text-slate-800">{row.label}</p>
                  <p className="text-xs text-slate-400 mt-0.5">{row.sub}</p>
                </div>
                <div className="text-right shrink-0">
                  <p className="font-black text-lg " style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif" }}><span className={row.color}>{row.val >= 0 ? "" : "-"}{fmtMoney(Math.abs(row.val))}</span></p>
                  {dolar && Math.abs(row.val) ? <p className="text-xs font-bold text-blue-600">{usdV(Math.abs(row.val))}</p> : null}
                </div>
              </div>
            </div>
          ))}
          <div className={"mt-4 rounded-2xl p-4 border-2 "+(margenNetoReal >= 0 ? "bg-emerald-50 border-emerald-300" : "bg-red-50 border-red-300")}>
            <div className="flex items-center gap-3">
              <span className="text-2xl">{margenNetoReal >= 0 ? "✅" : "⚠️"}</span>
              <div>
                <p className={"font-black text-sm "+(margenNetoReal >= 0 ? "text-emerald-800" : "text-red-800")}>
                  {margenNetoReal >= 0
                    ? "La ganaderia supera la alternativa financiera por "+fmtMoney(margenNetoReal)+"/ano"
                    : "La ganaderia rinde "+fmtMoney(Math.abs(margenNetoReal))+"/ano MENOS que una alternativa financiera"
                  }
                </p>
                {dolar ? <p className="text-sm font-black text-blue-700 mt-1">{"= " + usdV(margenNetoReal) + " / año en USD"}</p> : null}
                {hectareas ? <p className="text-xs text-slate-500 mt-0.5">{"= "+fmtMoney(Math.round(margenNetoReal/hectareas))+"/ha/ano | "+usdV(margenNetoReal/hectareas)+"/ha/ano"}</p> : null}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}


// ─── Movimientos multi-línea: normalización (compat con los viejos de 1 categoría) ───
function lineasMov(m) {
  if (!m) return [];
  if (Array.isArray(m.lineas) && m.lineas.length) return m.lineas;
  return [{ tipoId: m.tipoId, label: m.label, cab: m.cab, kgProm: m.kgProm, precioKg: m.precioKg }];
}
function cabDeMov(m)   { return lineasMov(m).reduce((s, l) => s + (Number(l.cab) || 0), 0); }
function kgDeMov(m)    { return lineasMov(m).reduce((s, l) => s + (Number(l.cab) || 0) * (Number(l.kgProm) || 0), 0); }
function pesosDeMov(m) { return lineasMov(m).reduce((s, l) => s + (Number(l.cab) || 0) * (Number(l.kgProm) || 0) * (Number(l.precioKg) || 0), 0); }

function VistaMovimientos({ movimientos, setMovimientos, onDeshacerMovimiento, onAplicarStock, movimientosAnio, kgVendidosTotal, ingresoVentas, costoCompras, kgHaAct, totalDestete, reciaDatos, terminacionDatos, hectareas, anoGanadero, hoy, global, onToast }) {
  const TIPOS_MOV = [
    { id: "venta-novillos",   label: "Venta novillos",        tipo: "venta",  emoji: "💚" },
    { id: "venta-vacas",      label: "Venta vacas descarte",  tipo: "venta",  emoji: "💚" },
    { id: "venta-terneros",   label: "Venta terneros",        tipo: "venta",  emoji: "💚" },
    { id: "compra-terneros",  label: "Compra terneros recría",tipo: "compra", emoji: "🔴" },
    { id: "compra-novillos",  label: "Compra novillos engorde",tipo:"compra", emoji: "🔴" },
  ];

  const [showForm, setShowForm] = useState(false);
  const pesoSugerido   = (tid) => tid === "venta-vacas" ? 420 : (String(tid).includes("terneros") ? 180 : 330);
  const precioSugerido = (tid) => {
    const g = global || {};
    if (String(tid).includes("terneros")) return g.precioInvernada ?? 1600;
    if (tid === "venta-novillos")         return g.precioNovilloInvernada ?? g.precioNovilloInmag ?? 1800;
    return g.precioNovilloInmag ?? 1800;
  };
  const lineaNueva = (tid) => ({ tipoId: tid, cab: 1, kgProm: pesoSugerido(tid), precioKg: precioSugerido(tid) });

  const [form, setForm] = useState({ tipo: "venta", fecha: hoy, obs: "", lineas: [{ tipoId: "venta-novillos", cab: 10, kgProm: 330, precioKg: global?.precioNovilloInmag ?? 1800 }] });

  const setLinea     = (i, patch) => setForm(p => ({ ...p, lineas: p.lineas.map((l, k) => k === i ? { ...l, ...patch } : l) }));
  const quitarLinea  = (i) => setForm(p => ({ ...p, lineas: p.lineas.filter((_, k) => k !== i) }));
  const agregarLinea = () => setForm(p => {
    const def = TIPOS_MOV.find(t => t.tipo === p.tipo);
    return { ...p, lineas: [...p.lineas, lineaNueva(def.id)] };
  });
  const cambiarOperacion = (tipo) => setForm(p => {
    const def = TIPOS_MOV.find(t => t.tipo === tipo);
    return { ...p, tipo, lineas: p.lineas.map(l => {
      const t = TIPOS_MOV.find(x => x.id === l.tipoId);
      return (t && t.tipo === tipo) ? l : { ...l, tipoId: def.id, kgProm: pesoSugerido(def.id), precioKg: precioSugerido(def.id) };
    }) };
  });
  const totalForm = form.lineas.reduce((s, l) => s + (Number(l.cab)||0) * (Number(l.kgProm)||0) * (Number(l.precioKg)||0), 0);
  const cabForm   = form.lineas.reduce((s, l) => s + (Number(l.cab)||0), 0);

  const agregarMovimiento = () => {
    const lineas = form.lineas.map(l => {
      const t = TIPOS_MOV.find(x => x.id === l.tipoId);
      const cab = Number(l.cab)||0, kgProm = Number(l.kgProm)||0, precioKg = Number(l.precioKg)||0;
      return { tipoId: l.tipoId, label: t?.label ?? "", cab, kgProm, precioKg, monto: cab * kgProm * precioKg };
    }).filter(l => l.cab > 0);
    if (!lineas.length) { onToast?.("Cargá al menos una categoría con cabezas.", "warn"); return; }
    const montoTotal = lineas.reduce((s, l) => s + l.monto, 0);
    const cabTotal   = lineas.reduce((s, l) => s + l.cab, 0);
    const resumen = lineas.map(l => l.cab + " " + String(l.label).replace(/^(Venta|Compra)\s+/i, "")).join(" + ");
    const nuevo = {
      id: Date.now(), tipo: form.tipo, fecha: form.fecha, obs: form.obs, anoGanadero,
      lineas, montoTotal, cab: cabTotal, kgTotal: lineas.reduce((s, l) => s + l.cab * l.kgProm, 0),
      tipoId: lineas[0].tipoId,
      label: (form.tipo === "venta" ? "Venta" : "Compra") + ": " + resumen,
    };
    setMovimientos(prev => [...prev, nuevo]);
    onAplicarStock?.(nuevo, false); // mueve el stock (venta saca / compra pone)
    setShowForm(false);
    setForm(p => ({ ...p, obs: "" }));
    onToast?.("✅ " + nuevo.label + " · $" + montoTotal.toLocaleString("es-AR") + " · stock ajustado", "success");
  };

  const kgProdEstimado = Math.round((totalDestete ?? 0) * 165 + ((reciaDatos?.novillos ?? 0) + (reciaDatos?.ternerosLiquidaMachos ?? 0) + (reciaDatos?.ternerosCompraMachos ?? 0)) * 320 + ((terminacionDatos?.novillosCampo ?? 0) + (terminacionDatos?.novillosFeedlot ?? 0)) * (terminacionDatos?.pesoPromedioKg ?? 420));
  const kgProdTotal = kgProdEstimado + Math.round(kgVendidosTotal);
  const kgHaTotal   = hectareas > 0 ? Math.round(kgProdTotal / hectareas) : 0;
  const margenMov   = ingresoVentas - costoCompras;
  const fmt         = (n) => Math.round(n).toLocaleString("es-AR");
  const fmtM        = (n) => "$" + Math.round(n).toLocaleString("es-AR");

  return (
    <div className="space-y-5 sim-zoom-enter">
      {/* KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          { label: "kg vendidos", value: fmt(Math.round(kgVendidosTotal)) + " kg", color: "text-emerald-700", bg: "bg-emerald-50 border-emerald-200" },
          { label: "Ingresos ventas", value: fmtM(ingresoVentas), color: "text-emerald-800", bg: "bg-emerald-50 border-emerald-200" },
          { label: "Costo compras", value: fmtM(costoCompras), color: "text-red-700", bg: "bg-red-50 border-red-200" },
          { label: "kg/ha c/ ventas", value: kgHaTotal + " kg/ha", color: "text-sky-700", bg: "bg-sky-50 border-sky-200" },
        ].map((k, i) => (
          <div key={i} className={`rounded-2xl border-2 p-3 ${k.bg} text-center`}>
            <p className="text-xs text-slate-500 font-semibold">{k.label}</p>
            <p className={`font-black text-lg ${k.color}`}>{k.value}</p>
          </div>
        ))}
      </div>

      {/* Comparativo kg */}
      <div className="bg-white rounded-2xl border-2 border-slate-200 p-4">
        <p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-3">📦 Producción vs ventas — {anoGanadero}</p>
        <div className="space-y-3">
          {[
            { label: "Kg producidos estimados (stock actual)", val: kgProdEstimado, color: "#3b82f6" },
            { label: "Kg vendidos registrados", val: Math.round(kgVendidosTotal), color: "#10b981" },
            { label: "Total kg campo (prod + ventas)", val: Math.round(kgProdTotal), color: "#064e3b" },
          ].map((row, i) => {
            const pct = kgProdTotal > 0 ? Math.round(row.val / kgProdTotal * 100) : 0;
            return (
              <div key={i}>
                <div className="flex justify-between text-xs mb-1">
                  <span className="text-slate-600">{row.label}</span>
                  <span className="font-black" style={{ color: row.color }}>{fmt(row.val)} kg · {pct}%</span>
                </div>
                <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                  <div className="h-full rounded-full" style={{ width: Math.min(100, pct) + "%", background: row.color }} />
                </div>
              </div>
            );
          })}
        </div>
        <div className="mt-3 pt-3 border-t border-slate-100 flex justify-between text-xs flex-wrap gap-2">
          <span className="text-slate-500">Sin ventas: <b className="text-slate-700">{hectareas > 0 ? Math.round(kgProdEstimado/hectareas) : 0} kg/ha</b></span>
          <span className="text-slate-500">Con ventas: <b className="text-sky-700">{kgHaTotal} kg/ha</b></span>
        </div>
      </div>

      {/* Balance movimientos */}
      {(ingresoVentas > 0 || costoCompras > 0) && (
        <div className={`rounded-2xl border-2 p-4 ${margenMov >= 0 ? "bg-emerald-50 border-emerald-200" : "bg-red-50 border-red-200"}`}>
          <div className="flex justify-between items-center">
            <div>
              <p className="text-xs font-black uppercase tracking-widest text-slate-500">Balance movimientos</p>
              <p className="text-xs text-slate-400 mt-0.5">Ingresos ventas − Costo compras</p>
            </div>
            <p className={`font-black text-2xl ${margenMov >= 0 ? "text-emerald-700" : "text-red-700"}`}>{fmtM(margenMov)}</p>
          </div>
        </div>
      )}

      {/* Botón agregar */}
      <button onClick={() => setShowForm(s => !s)}
        className="w-full py-3 rounded-2xl border-2 border-dashed border-emerald-300 text-emerald-700 font-black text-sm hover:bg-emerald-50 transition-all">
        {showForm ? "✕ Cancelar" : "+ Registrar movimiento"}
      </button>

      {/* Formulario */}
      {showForm && (
        <div className="bg-white rounded-2xl border-2 border-emerald-200 p-4 space-y-4">
          <p className="text-xs font-black uppercase tracking-widest text-slate-500">Nuevo movimiento</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold text-slate-500">Operación</label>
              <div className="mt-1 flex gap-2">
                {[{ id: "venta", label: "💚 Venta" }, { id: "compra", label: "🔴 Compra" }].map(o => (
                  <button key={o.id} onClick={() => cambiarOperacion(o.id)}
                    className="flex-1 py-2 rounded-xl text-sm font-black transition-all"
                    style={form.tipo === o.id ? { background: "#163D44", color: "#fff" } : { background: "#fff", border: "1px solid #C9D6CC", color: "#5A6B6E" }}>
                    {o.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="text-xs font-bold text-slate-500">Fecha</label>
              <input type="date" value={form.fecha} onChange={e => setForm(p => ({ ...p, fecha: e.target.value }))}
                className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none" />
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-bold text-slate-500">Categorías — podés cargar varias en el mismo movimiento</label>
            {form.lineas.map((l, i) => (
              <div key={i} className="rounded-xl p-2.5" style={{ background: "#F7FAF7", border: "1px solid #E6EBE5" }}>
                <div className="flex items-center gap-2 mb-2">
                  <select value={l.tipoId}
                    onChange={e => setLinea(i, { tipoId: e.target.value, kgProm: pesoSugerido(e.target.value), precioKg: precioSugerido(e.target.value) })}
                    className="flex-1 border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm font-bold focus:outline-none">
                    {TIPOS_MOV.filter(t => t.tipo === form.tipo).map(t => <option key={t.id} value={t.id}>{t.emoji} {t.label}</option>)}
                  </select>
                  {form.lineas.length > 1 && (
                    <button onClick={() => quitarLinea(i)} className="text-slate-300 hover:text-red-500 font-black px-1 shrink-0">✕</button>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="text-[10px] font-bold text-slate-400">Cabezas</label>
                    <input type="number" min="0" value={l.cab} onChange={e => setLinea(i, { cab: e.target.value })}
                      className="mt-0.5 w-full border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm focus:outline-none" />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-400">kg/cab</label>
                    <input type="number" min="0" value={l.kgProm} onChange={e => setLinea(i, { kgProm: e.target.value })}
                      className="mt-0.5 w-full border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm focus:outline-none" />
                  </div>
                  <div>
                    <label className="text-[10px] font-bold text-slate-400">$/kg vivo</label>
                    <input type="number" min="0" value={l.precioKg} onChange={e => setLinea(i, { precioKg: e.target.value })}
                      className="mt-0.5 w-full border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm focus:outline-none" />
                  </div>
                </div>
                <p className="text-right text-xs font-black mt-1.5" style={{ color: form.tipo === "venta" ? "#1F7A3D" : "#C23B3B" }}>
                  {fmt(Math.round((Number(l.cab)||0) * (Number(l.kgProm)||0)))} kg · {fmtM((Number(l.cab)||0) * (Number(l.kgProm)||0) * (Number(l.precioKg)||0))}
                </p>
              </div>
            ))}
            <button onClick={agregarLinea}
              className="w-full py-2 rounded-xl border-2 border-dashed text-sm font-black transition-all"
              style={{ borderColor: "#9DBAB0", color: "#163D44", background: "#fff" }}>
              + Agregar categoría
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-bold text-slate-500">Total estimado</label>
              <div className="mt-1 w-full border-2 border-slate-100 rounded-xl px-3 py-2 text-sm bg-slate-50 font-black"
                style={{ color: form.tipo === "venta" ? "#1F7A3D" : "#C23B3B" }}>
                {fmtM(totalForm)} <span className="text-xs font-bold text-slate-400">· {cabForm} cab</span>
              </div>
            </div>
            <div>
              <label className="text-xs font-bold text-slate-500">Observaciones (opcional)</label>
              <input type="text" value={form.obs} onChange={e => setForm(p => ({ ...p, obs: e.target.value }))} placeholder="Ej: Feria Liniers, Campo La Loma..."
                className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none" />
            </div>
          </div>
          <button onClick={agregarMovimiento}
            className="w-full py-2.5 bg-emerald-600 text-white font-black rounded-xl hover:bg-emerald-700 transition-all active:scale-95">
            ✅ Guardar movimiento
          </button>
        </div>
      )}

      {/* Lista */}
      {movimientosAnio.length > 0 && (
        <div className="space-y-2">
          <p className="text-xs font-black uppercase tracking-widest text-slate-500">Movimientos {anoGanadero}</p>
          {[...movimientosAnio].sort((a,b) => (b.fecha ?? "").localeCompare(a.fecha ?? "")).map(m => {
            if (m.tipo === "traspaso") {
              return (
                <div key={m.id} className=" border-2 p-3 flex items-center gap-3" style={{ borderRadius: 16, background: "#EAF1F0", borderColor: "#9DBAB0" }}>
                  <span className="text-2xl">{m.emoji ?? "🔄"}</span>
                  <div className="flex-1 min-w-0">
                    <p className="font-black text-sm" style={{ color: "#163D44" }}>{m.label}</p>
                    <p className="text-xs text-slate-500 truncate">{m.fecha} · {m.detalle}</p>
                  </div>
                  {onDeshacerMovimiento && (
                    <button onClick={() => { if (window.confirm("¿Deshacer este movimiento? Los animales vuelven a donde estaban antes.")) onDeshacerMovimiento(m); }}
                      className="text-xs font-black px-3 py-1.5 rounded-lg shrink-0" style={{ color: "#163D44", background: "#fff", border: "1px solid #9DBAB0" }}>
                      ↩ Deshacer
                    </button>
                  )}
                  <button onClick={() => { if (window.confirm("¿Borrar solo el registro del historial? (No mueve animales.)")) setMovimientos(prev => prev.filter(x => x.id !== m.id)); }}
                    className="text-slate-300 hover:text-red-500 font-black transition-colors shrink-0">✕</button>
                </div>
              );
            }
            const tipoInfo = TIPOS_MOV.find(t => t.id === m.tipoId) ?? {};
            const esVenta = m.tipo === "venta";
            return (
              <div key={m.id} className={`rounded-2xl border-2 p-3 flex items-center gap-3 ${esVenta ? "bg-emerald-50 border-emerald-200" : "bg-red-50 border-red-200"}`}>
                <span className="text-2xl">{tipoInfo.emoji ?? (esVenta ? "💚" : "🔴")}</span>
                <div className="flex-1 min-w-0">
                  <p className="font-black text-sm text-slate-800">{m.label}</p>
                  <p className="text-xs text-slate-500">{m.fecha} · {cabDeMov(m)} cab</p>
                  {lineasMov(m).map((l, k) => (
                    <p key={k} className="text-[11px] text-slate-400 truncate">• {l.cab} {String(l.label || "").replace(/^(Venta|Compra)\s+/i, "")} · {fmt(l.kgProm)} kg/cab · ${fmt(l.precioKg)}/kg</p>
                  ))}
                  {m.obs && <p className="text-xs text-slate-400 italic truncate">{m.obs}</p>}
                </div>
                <div className="text-right shrink-0">
                  <p className="text-xs text-slate-400">{fmt(Math.round(kgDeMov(m)))} kg</p>
                  <p className={`font-black text-sm ${esVenta ? "text-emerald-700" : "text-red-700"}`}>{esVenta ? "+" : "−"}{fmtM(pesosDeMov(m))}</p>
                </div>
                <button onClick={() => { if (window.confirm("¿Eliminar este movimiento? Se revierte el ajuste de stock.")) { onAplicarStock?.(m, true); setMovimientos(prev => prev.filter(x => x.id !== m.id)); } }}
                  className="text-slate-300 hover:text-red-500 font-black transition-colors shrink-0">✕</button>
              </div>
            );
          })}
        </div>
      )}

      {movimientosAnio.length === 0 && !showForm && (
        <div className="text-center py-10 text-slate-400">
          <p className="text-3xl mb-2">🔄</p>
          <p className="text-sm font-semibold">Sin movimientos en {anoGanadero}</p>
          <p className="text-xs mt-1">Registrá ventas y compras para que impacten en el rendimiento kg/ha</p>
        </div>
      )}
    </div>
  );
}

// top-level helpers — avoid JSX parser conflict and TDZ issues inside MiCampo
function calcMesesHastaJunio(mes, anio) {
  const paricion   = new Date(anio, mes, 1);
  const cierreAnio = paricion.getMonth() >= 6 ? paricion.getFullYear() + 1 : paricion.getFullYear();
  const cierre     = new Date(cierreAnio, 5, 30);
  const diff       = (cierre - paricion) / (1000 * 60 * 60 * 24 * 30);
  return Math.max(0, Math.round(diff));
}

function calcLote(offset, paricionMes, paricionAnio, ternNacidosVivos, pesoNacimiento, gdpTernero, meseDestete, MESES_ES) {
  const mes      = (paricionMes + offset) % 12;
  const anio     = (paricionMes + offset) < 12 ? paricionAnio : paricionAnio + 1;
  const mCierre  = calcMesesHastaJunio(mes, anio);
  const cabLote  = Math.round(ternNacidosVivos / 3);
  const acumMensual = Array.from({ length: Math.min(mCierre, 12) }, function(_, i) {
    return {
      mes: MESES_ES[(mes + i) % 12],
      diasAcum:    (i + 1) * 30,
      kgPorCab:    Math.round(pesoNacimiento + (i + 1) * 30 * gdpTernero),
      kgTotales:   Math.round(cabLote * (pesoNacimiento + (i + 1) * 30 * gdpTernero)),
      esMesDestete:(i + 1) === meseDestete,
    };
  });
  const kgAlDestete = Math.round(pesoNacimiento + meseDestete * 30 * gdpTernero);
  const kgAlCierre  = mCierre < meseDestete ? kgAlDestete : Math.round(pesoNacimiento + mCierre * 30 * gdpTernero);
  return { mes, anio, mCierre, cabLote, acumMensual, kgAlDestete, kgAlCierre };
}

function calcTablaAcum(mesesHastaCierre, paricionMes, pesoNacimiento, gdpTernero, gdpNovilloInv, gdpNovilloFaena, meseDestete, MESES_ES) {
  const len = Math.min(mesesHastaCierre, 12);
  const result = [];
  for (let i = 0; i !== len; i++) {
    const m = i + 1;
    result.push({
      mes: MESES_ES[(paricionMes + i) % 12],
      kgTernero:    Math.round(pesoNacimiento + m * 30 * gdpTernero),
      kgNovilloInv: Math.round(pesoNacimiento + m * 30 * gdpNovilloInv),
      kgNovFaena:   Math.round(pesoNacimiento + m * 30 * gdpNovilloFaena),
      esMesDestete: m === meseDestete,
    });
  }
  return result;
}

function calcHistorialKgHa(historialAnos, pVacaDescarte, pTerneroInvernada, pNovilloInvernada, pNovilloFaena, hectareas, anoGanadero, kgHaAct, kgTotalAct, kgHaProx, kgTotalProx) {
  const entries = Object.entries(historialAnos || {}).sort();
  const result = entries.map(function(entry) {
    const ano = entry[0]; const snap = entry[1];
    const cr = snap.cria        || {};
    const re = snap.recria      || {};
    const te = snap.terminacion || {};
    const madresCr = (cr.vacas || 0) + (cr.vaquillonas || 0);
    const descCr   = cr.vacias || Math.max(0, madresCr - Math.round(madresCr * 0.85));
    const kg = descCr * pVacaDescarte + (re.ternerosLiquidaMachos || 0) * pTerneroInvernada + (re.novillos || 0) * pNovilloInvernada + ((te.novillosCampo || 0) + (te.novillosFeedlot || 0)) * pNovilloFaena;
    return { ano: ano.slice(0, 4), tipo: "real", kgHa: hectareas ? Math.round(kg / hectareas) : 0, kg: kg };
  });
  result.push({ ano: anoGanadero.slice(0, 4), tipo: "real",       kgHa: kgHaAct,  kg: kgTotalAct  });
  result.push({ ano: "Proy.",                 tipo: "proyectado", kgHa: kgHaProx, kg: kgTotalProx });
  return result;
}

// ── Asesor Ganadero IA ────────────────────────────────────────────────────────
// Llama a la API de Anthropic con el contexto del campo o simulador
function AsesorIA({ contexto, titulo, placeholder, color = "emerald" }) {
  const [open,     setOpen]     = React.useState(false);
  const [pregunta, setPregunta] = React.useState("");
  const [respuesta,setRespuesta]= React.useState("");
  const [loading,  setLoading]  = React.useState(false);
  const [error,    setError]    = React.useState("");

  const COLORS = {
    emerald: { btn: "bg-emerald-600 hover:bg-emerald-700", border: "border-emerald-300", bg: "bg-emerald-50", text: "text-emerald-800" },
    amber:   { btn: "bg-amber-500 hover:bg-amber-600",     border: "border-amber-300",   bg: "bg-amber-50",   text: "text-amber-800"   },
    blue:    { btn: "bg-blue-600 hover:bg-blue-700",       border: "border-blue-300",     bg: "bg-blue-50",    text: "text-blue-800"    },
    violet:  { btn: "bg-violet-600 hover:bg-violet-700",   border: "border-violet-300",  bg: "bg-violet-50",  text: "text-violet-800"  },
  };
  const c = COLORS[color] || COLORS.emerald;

  const consultar = async () => {
    if (!pregunta.trim() && !contexto) return;
    setLoading(true);
    setRespuesta("");
    setError("");
    try {
      const sistemaPrompt = `Sos un asesor ganadero experto en ganadería vacuna argentina. 
Analizás datos reales del campo y dás recomendaciones concretas, prácticas y directas.
Usás números cuando es relevante. Hablás en castellano argentino.
Sos directo — primero el veredicto, después el análisis. Máximo 250 palabras.`;

      const mensajeUsuario = contexto
        ? `DATOS DEL CAMPO:\n${contexto}\n\n${pregunta ? `CONSULTA: ${pregunta}` : "Dame tu análisis y veredicto sobre estos datos."}`
        : pregunta;

      const response = await fetch("/api/claude", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 1000,
          system: sistemaPrompt,
          messages: [{ role: "user", content: mensajeUsuario }],
        }),
      });
      const data = await response.json();
      const texto = data?.content?.[0]?.text ?? "";
      if (!texto) throw new Error(data?.error?.message || "Sin respuesta");
      setRespuesta(texto);
    } catch (e) {
      setError("Error al consultar: " + e.message);
    } finally {
      setLoading(false);
    }
  };

  if (!open) return (
    <button onClick={() => setOpen(true)}
      className={`flex items-center gap-2 px-4 py-2.5 rounded-2xl text-white text-xs font-black transition-all active:scale-95 shadow-md ${c.btn}`}>
      🤖 Consultá al asesor IA
    </button>
  );

  return (
    <div className={`border-2 rounded-3xl overflow-hidden ${c.border}`}>
      <div className={`px-4 py-3 flex items-center justify-between ${c.bg}`}>
        <div className="flex items-center gap-2">
          <span className="text-xl">🤖</span>
          <div>
            <p className={`text-xs font-black uppercase tracking-widest ${c.text}`}>Asesor Ganadero IA</p>
            {titulo && <p className="text-xs text-slate-500">{titulo}</p>}
          </div>
        </div>
        <button onClick={() => { setOpen(false); setRespuesta(""); setPregunta(""); }}
          className="text-slate-400 hover:text-slate-600 font-black text-sm px-2">✕</button>
      </div>

      {/* Contexto automático */}
      {contexto && (
        <div className="px-4 py-2 bg-slate-50 border-b border-slate-100">
          <p className="text-xs text-slate-400 font-semibold">📊 Datos enviados al asesor:</p>
          <p className="text-xs text-slate-500 mt-0.5 line-clamp-2">{contexto.slice(0, 150)}...</p>
        </div>
      )}

      <div className="p-4 space-y-3">
        {/* Input de pregunta */}
        <div>
          <textarea
            value={pregunta}
            onChange={e => setPregunta(e.target.value)}
            placeholder={placeholder || "¿Qué querés saber? (opcional — si no escribís nada, el asesor analiza los datos automáticamente)"}
            rows={2}
            className={`w-full border-2 ${c.border} rounded-xl px-3 py-2 text-sm focus:outline-none resize-none`}
          />
        </div>

        <button onClick={consultar} disabled={loading}
          className={`w-full py-2.5 rounded-xl text-white text-sm font-black transition-all active:scale-95 disabled:opacity-60 ${c.btn}`}>
          {loading ? "⏳ Analizando..." : "🔍 Analizar"}
        </button>

        {/* Respuesta */}
        {respuesta && (
          <div className={`${c.bg} border ${c.border} rounded-2xl p-4`}>
            <p className={`text-xs font-black uppercase tracking-widest ${c.text} mb-3`}>📋 Análisis del asesor</p>
            <div className="text-sm text-slate-700 leading-relaxed space-y-2">
              {respuesta.split('\n').map((line, i) => {
                if (!line.trim()) return <div key={i} className="h-1" />;
                // H3 ###
                if (line.startsWith('### ')) return <h3 key={i} className="font-black text-slate-800 text-base mt-3 mb-1">{line.replace('### ','')}</h3>;
                // H2 ##
                if (line.startsWith('## ')) return <h2 key={i} className="font-black text-slate-900 text-lg mt-3 mb-1 border-b border-slate-200 pb-1">{line.replace('## ','')}</h2>;
                // H1 #
                if (line.startsWith('# ')) return <h1 key={i} className="font-black text-slate-900 text-xl mt-3 mb-2">{line.replace('# ','')}</h1>;
                // List item -
                if (line.startsWith('- ') || line.startsWith('* ')) {
                  const content = line.replace(/^[-*] /, '').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
                  return <div key={i} className="flex gap-2 items-start"><span className={`${c.text} font-black mt-0.5`}>•</span><span dangerouslySetInnerHTML={{__html: content}} /></div>;
                }
                // Numbered list
                if (/^\d+\./.test(line)) {
                  const content = line.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
                  return <div key={i} className="flex gap-2 items-start"><span className={`${c.text} font-black min-w-[20px]`}>{line.match(/^\d+/)[0]}.</span><span dangerouslySetInnerHTML={{__html: content.replace(/^\d+\.\s*/,'')}} /></div>;
                }
                // Warning ⚠️
                if (line.includes('⚠️') || line.includes('Atención')) {
                  const content = line.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
                  return <div key={i} className="bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 text-amber-800 text-sm" dangerouslySetInnerHTML={{__html: content}} />;
                }
                // Separator ---
                if (/^-{3,}$/.test(line.trim())) return <hr key={i} className="border-slate-200 my-2" />;
                // Normal paragraph with bold
                const content = line.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
                return <p key={i} dangerouslySetInnerHTML={{__html: content}} />;
              })}
            </div>
          </div>
        )}

        {error && (
          <div className="bg-red-50 border border-red-200 rounded-xl p-3">
            <p className="text-xs text-red-600 font-bold">{error}</p>
          </div>
        )}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// DIAGNÓSTICO DE PREÑEZ — Tacto / Ecografía (pestaña dentro de Cría)
// Registra sesiones de tacto/eco POR CICLO de servicio. Esta preñez es de un
// ciclo distinto al ternero al pie (una vaca puede estar preñada del servicio
// nuevo Y con ternero al pie del servicio anterior). Por eso cada sesión lleva
// su servicio + año, y la parición resultante es del año siguiente.
// ═══════════════════════════════════════════════════════════════════════════
const SERVICIOS_DIAG = {
  primavera: { label: "Servicio primavera", emoji: "🌸", mesServ: 10 }, // ~Noviembre
  verano:    { label: "Servicio verano",    emoji: "☀️", mesServ: 0  }, // ~Enero
  otoño:     { label: "Servicio otoño",     emoji: "🍂", mesServ: 3  }, // ~Abril
};
const MESES_AB = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
const GESTACION_MESES = 9;   // gestación bovina ≈ 9 meses
const MESES_AL_DESTETE = 6;  // destete típico ≈ 6 meses post-parición

function DiagNum({ label, value, onChange, accent = "slate", sub }) {
  const set = (e) => { const v = parseInt(e.target.value); onChange(Number.isFinite(v) ? Math.max(0, v) : 0); };
  return (
    <div>
      <p className="text-xs text-slate-500 font-bold mb-1">{label}</p>
      <input type="number" min="0" inputMode="numeric" value={value}
        onChange={set}
        className={`w-full text-2xl font-black bg-transparent focus:outline-none text-${accent}-800`} />
      {sub && <p className="text-[11px] text-slate-400">{sub}</p>}
    </div>
  );
}

function DiagnosticoPreniez({ criaDatos, setCriaActiva, anoViendo, onToast }) {
  const diagnosticos = criaDatos.diagnosticos ?? [];
  const madresActuales = (criaDatos.vacas || 0) + (criaDatos.vaquillonas1 ?? criaDatos.vaquillonas ?? 0) + (criaDatos.vaquillonas2 || 0);

  const addDiag = () => setCriaActiva((p) => ({
    ...p,
    diagnosticos: [...(p.diagnosticos ?? []), {
      id: "diag_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
      tipo: "tacto",
      fecha: hoyLocalISO(),
      servicio: "primavera",
      anioServicio: new Date().getFullYear(),
      vacasRevisadas: madresActuales,
      preniadas: 0,
      rechazo: 0,
      rechazoAplicado: false,
      ternerosNacidos: 0,
      ternerasNacidas: 0,
    }],
  }));
  const updDiag = (id, patch) => setCriaActiva((p) => ({
    ...p,
    diagnosticos: (p.diagnosticos ?? []).map((d) => (d.id === id ? { ...d, ...patch } : d)),
  }));
  const delDiag = (id) => setCriaActiva((p) => ({
    ...p,
    diagnosticos: (p.diagnosticos ?? []).filter((d) => d.id !== id),
  }));

  // Totales
  const totRev = diagnosticos.reduce((s, d) => s + (d.vacasRevisadas || 0), 0);
  const totPren = diagnosticos.reduce((s, d) => s + (d.preniadas || 0), 0);
  const totRech = diagnosticos.reduce((s, d) => s + (d.rechazo || 0), 0);
  const pctGlobal = totRev > 0 ? Math.round(totPren / totRev * 100) : 0;

  return (
    <div className="sim-zoom-enter space-y-4">
      {/* Intro */}
      <div className="rounded-3xl p-5 bg-gradient-to-br from-sky-50 to-cyan-50 border-2 border-sky-100">
        <p className="text-base font-black text-sky-800 tracking-tight">🔬 Tacto / Ecografía — diagnóstico de preñez</p>
        <p className="text-xs text-sky-600 mt-1 leading-snug">
          Cada sesión es de un <b>servicio</b> (ciclo) puntual. Ojo: esta preñez es del servicio nuevo y pare el <b>año que viene</b> —
          es distinta del ternero al pie que estás por destetar (ese vino del servicio anterior). Por eso cada sesión lleva su año de ciclo.
        </p>
      </div>

      {/* Resumen */}
      {diagnosticos.length > 0 && (
        <div className="rounded-2xl bg-white border-2 border-slate-100 p-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div><p className="text-[11px] text-slate-400 font-bold uppercase tracking-widest">Revisadas</p><p className="text-xl font-black text-slate-700">{totRev}</p></div>
          <div><p className="text-[11px] text-slate-400 font-bold uppercase tracking-widest">Preñadas</p><p className="text-xl font-black text-emerald-700">{totPren}</p></div>
          <div><p className="text-[11px] text-slate-400 font-bold uppercase tracking-widest">% Preñez global</p><p className="text-xl font-black text-emerald-700">{pctGlobal}%</p></div>
          <div><p className="text-[11px] text-slate-400 font-bold uppercase tracking-widest">A rechazo</p><p className="text-xl font-black text-rose-700">{totRech}</p></div>
        </div>
      )}

      {/* Botón agregar */}
      {!anoViendo && (
        <button onClick={addDiag}
          className="w-full bg-sky-600 hover:bg-sky-700 text-white font-black text-sm px-3 py-3 rounded-2xl transition-all active:scale-95">
          + Nueva sesión de tacto / eco
        </button>
      )}

      {diagnosticos.length === 0 && (
        <p className="text-center text-slate-400 text-sm py-6">Todavía no cargaste ninguna sesión de tacto o ecografía.</p>
      )}

      {/* Sesiones */}
      {diagnosticos.map((d) => {
        const pct = d.vacasRevisadas > 0 ? Math.round((d.preniadas || 0) / d.vacasRevisadas * 100) : 0;
        const vacias = Math.max(0, (d.vacasRevisadas || 0) - (d.preniadas || 0));
        const pctVacias = 100 - pct;
        const totalNac = (d.ternerosNacidos || 0) + (d.ternerasNacidas || 0);
        const pctMachos = totalNac > 0 ? Math.round((d.ternerosNacidos || 0) / totalNac * 100) : 0;
        const srv = SERVICIOS_DIAG[d.servicio] || SERVICIOS_DIAG.primavera;
        // Parición = servicio + 9 meses de gestación (rueda de año si pasa diciembre)
        const mesServ = srv.mesServ ?? 10;
        const parRaw = mesServ + GESTACION_MESES;
        const mesParicion = parRaw % 12;
        const anioParicion = (d.anioServicio || new Date().getFullYear()) + Math.floor(parRaw / 12);
        // Destete ≈ 6 meses después de la parición
        const desRaw = parRaw + MESES_AL_DESTETE;
        const mesDestete = desRaw % 12;
        const anioDestete = (d.anioServicio || new Date().getFullYear()) + Math.floor(desRaw / 12);
        return (
          <div key={d.id} className="rounded-3xl border-2 border-slate-100 bg-white overflow-hidden shadow-sm">
            {/* Header: tipo + borrar */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
              <div className="flex gap-1.5">
                <button onClick={() => updDiag(d.id, { tipo: "tacto" })}
                  className={`px-3 py-1.5 rounded-xl text-xs font-black border-2 transition-all ${d.tipo === "tacto" ? "bg-purple-600 text-white border-purple-600" : "bg-white text-slate-400 border-slate-200"}`}>✋ Tacto</button>
                <button onClick={() => updDiag(d.id, { tipo: "eco" })}
                  className={`px-3 py-1.5 rounded-xl text-xs font-black border-2 transition-all ${d.tipo === "eco" ? "bg-sky-600 text-white border-sky-600" : "bg-white text-slate-400 border-slate-200"}`}>📡 Ecografía</button>
              </div>
              {!anoViendo && (
                <button onClick={() => delDiag(d.id)} className="text-slate-300 hover:text-red-500 font-black px-1">✕</button>
              )}
            </div>

            <div className="p-4 space-y-4">
              {/* Banner del ciclo — para no perderse de qué año es */}
              <div className="rounded-2xl bg-amber-50 border-2 border-amber-200 p-3">
                <p className="text-[11px] uppercase tracking-widest font-black text-amber-700 mb-2">Ciclo</p>
                <div className="flex flex-wrap items-center gap-2">
                  <select value={d.servicio} onChange={(e) => updDiag(d.id, { servicio: e.target.value })}
                    className="text-sm font-black bg-white border-2 border-amber-200 rounded-xl px-2 py-1.5 text-amber-800 focus:outline-none">
                    {Object.keys(SERVICIOS_DIAG).map((k) => <option key={k} value={k}>{SERVICIOS_DIAG[k].label}</option>)}
                  </select>
                  <select value={d.anioServicio} onChange={(e) => updDiag(d.id, { anioServicio: parseInt(e.target.value) })}
                    className="text-sm font-black bg-white border-2 border-amber-200 rounded-xl px-2 py-1.5 text-amber-800 focus:outline-none">
                    {[new Date().getFullYear() - 2, new Date().getFullYear() - 1, new Date().getFullYear(), new Date().getFullYear() + 1].map((y) => <option key={y} value={y}>{y}</option>)}
                  </select>
                </div>
                <p className="text-xs text-amber-700 mt-2 font-bold leading-relaxed">{srv.emoji} {srv.label} {d.anioServicio} → 🐮 Parición {MESES_AB[mesParicion]} {anioParicion} → 🥛 Destete {MESES_AB[mesDestete]} {anioDestete}</p>
                <div className="mt-2">
                  <p className="text-[11px] text-slate-400 font-bold mb-0.5">Fecha del diagnóstico</p>
                  <input type="date" value={d.fecha} onChange={(e) => updDiag(d.id, { fecha: e.target.value })}
                    className="text-xs font-bold bg-white border-2 border-amber-200 rounded-xl px-2 py-1.5 text-slate-700 focus:outline-none" />
                </div>
              </div>

              {/* Revisadas + preñadas */}
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3">
                  <DiagNum label="Vacas revisadas" value={d.vacasRevisadas} onChange={(v) => updDiag(d.id, { vacasRevisadas: v })} accent="slate" />
                </div>
                <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-3">
                  <DiagNum label="🐄 Preñadas" value={d.preniadas} onChange={(v) => updDiag(d.id, { preniadas: v })} accent="emerald" sub="contadas en el tacto/eco" />
                </div>
              </div>

              {/* Resultado: % preñez + vacías */}
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-2xl bg-emerald-600 text-white p-3">
                  <p className="text-[11px] uppercase tracking-widest font-black opacity-80">% Preñez</p>
                  <p className="text-3xl font-black">{pct}%</p>
                  <p className="text-[11px] opacity-80">{d.preniadas || 0} de {d.vacasRevisadas || 0}</p>
                </div>
                <div className="rounded-2xl bg-rose-50 border-2 border-rose-200 p-3">
                  <p className="text-[11px] uppercase tracking-widest font-black text-rose-600">Vacías</p>
                  <p className="text-3xl font-black text-rose-700">{vacias}</p>
                  <p className="text-[11px] text-rose-500">{pctVacias}% no preñadas</p>
                </div>
              </div>

              {/* Rechazo manual */}
              <div className="rounded-2xl bg-slate-50 border-2 border-slate-200 p-3">
                <div className="flex items-end justify-between gap-3">
                  <DiagNum label="🔻 A rechazo (manual)" value={d.rechazo} onChange={(v) => updDiag(d.id, { rechazo: v })} accent="rose" sub={`sugerido: ${vacias} vacías`} />
                  {!anoViendo && d.rechazo > 0 && !d.rechazoAplicado && (
                    <button onClick={() => {
                      setCriaActiva((p) => ({ ...p, vacas: Math.max(0, (p.vacas ?? 0) - d.rechazo), vacaCut: (p.vacaCut ?? 0) + d.rechazo }));
                      updDiag(d.id, { rechazoAplicado: true });
                      onToast && onToast(`🔻 ${d.rechazo} vacas pasadas a Vaca CUT (descarte)`, "success");
                    }}
                      className="shrink-0 bg-rose-600 hover:bg-rose-700 text-white font-black text-xs px-3 py-2 rounded-xl transition-all active:scale-95">
                      → Pasar a descarte
                    </button>
                  )}
                  {d.rechazoAplicado && <span className="shrink-0 text-xs font-black text-emerald-700">✅ Aplicado a descarte</span>}
                </div>
              </div>

              {/* Parición resultante — terneros/terneras nacidos de ESTE ciclo */}
              <div className="rounded-2xl bg-sky-50 border-2 border-sky-200 p-3 space-y-2">
                <p className="text-[11px] uppercase tracking-widest font-black text-sky-700">
                  Parición {MESES_AB[mesParicion]} {anioParicion} — nacidos de este ciclo
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <div className="bg-white border border-blue-200 rounded-xl p-2.5">
                    <DiagNum label="♂ Terneros (machos)" value={d.ternerosNacidos} onChange={(v) => updDiag(d.id, { ternerosNacidos: v })} accent="blue" />
                  </div>
                  <div className="bg-white border border-rose-200 rounded-xl p-2.5">
                    <DiagNum label="♀ Terneras (hembras)" value={d.ternerasNacidas} onChange={(v) => updDiag(d.id, { ternerasNacidas: v })} accent="rose" />
                  </div>
                </div>
                {totalNac > 0 && (
                  <p className="text-xs text-sky-700 font-bold">
                    Total: {totalNac} nacidos · {pctMachos}% machos · del {srv.label.toLowerCase()} {d.anioServicio}
                  </p>
                )}
                {/* Sync al rodeo: los nacidos son stock real → ciclo con terneros al pie */}
                {totalNac > 0 && !anoViendo && (
                  d.nacidosPasados ? (
                    <div className="rounded-xl bg-emerald-100 px-3 py-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-black text-emerald-800">✅ {totalNac} pasados al rodeo</span>
                      <button onClick={() => {
                        setCriaActiva((p) => ({
                          ...p,
                          ciclos: (p.ciclos ?? []).filter((c) => c.origenTacto !== d.id),
                          diagnosticos: (p.diagnosticos ?? []).map((x) => x.id === d.id ? { ...x, nacidosPasados: false } : x),
                        }));
                        onToast && onToast("↩ Deshecho — sacados del rodeo", "success");
                      }} className="text-xs font-black text-rose-600 hover:underline shrink-0">↩ deshacer</button>
                    </div>
                  ) : (
                    <button onClick={() => {
                      const pctM = totalNac > 0 ? Math.round((d.ternerosNacidos || 0) / totalNac * 100) : 50;
                      setCriaActiva((p) => ({
                        ...p,
                        ciclos: [...(p.ciclos ?? []), {
                          id: "ciclo_tacto_" + d.id,
                          servicio: d.servicio,
                          paricionMes: mesParicion,
                          paricionAnio: anioParicion,
                          mesesDestete: 7,
                          pctPreniez: 0, pctDestete: 0,
                          pesoDesteteKg: 187,
                          ternerosAlPie: totalNac,
                          ternerosAlPieMachos: d.ternerosNacidos || 0,
                          ternerosAlPieHembras: d.ternerasNacidas || 0,
                          pctMachos: pctM,
                          estado: "al_pie",
                          ternerosDestetados: 0, machosDestetados: 0, hembrasDestetadas: 0,
                          fechaDesteReal: null, transferidoRecria: false,
                          origenTacto: d.id,
                        }],
                        diagnosticos: (p.diagnosticos ?? []).map((x) => x.id === d.id ? { ...x, nacidosPasados: true } : x),
                      }));
                      onToast && onToast(`🐄 ${totalNac} terneros pasados al rodeo`, "success");
                    }}
                      className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95">
                      🐄 Pasar {totalNac} nacidos al rodeo →
                    </button>
                  )
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}


/* ═══ Vista Histórico — comparativa de años cerrados ═══ */
/* Mini-línea de tendencia (SVG inline) */
function Sparkline({ series, color = "#2F9D4E" }) {
  const w = 220, h = 40, pad = 5;
  const idx = series.map((v, i) => ({ v, i })).filter(o => o.v != null && !isNaN(o.v));
  if (idx.length === 0) return <svg width="100%" viewBox={`0 0 ${w} ${h}`} />;
  const vals = idx.map(o => o.v);
  const min = Math.min(...vals), max = Math.max(...vals), range = (max - min) || 1;
  const n = series.length;
  const X = (i) => pad + (n <= 1 ? (w - 2 * pad) / 2 : (i / (n - 1)) * (w - 2 * pad));
  const Y = (v) => h - pad - ((v - min) / range) * (h - 2 * pad);
  const pts = idx.map(o => `${X(o.i)},${Y(o.v)}`);
  return (
    <svg width="100%" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ display: "block" }}>
      {idx.length > 1 && <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />}
      {idx.map((o, k) => <circle key={k} cx={X(o.i)} cy={Y(o.v)} r={k === idx.length - 1 ? 3.5 : 2} fill={color} />)}
    </svg>
  );
}

function VistaHistorico({ historialAnos = {}, actual, onVerAno, onEditarNota }) {
  const anios = Object.keys(historialAnos).sort();
  const cols = [
    ...anios.map(a => ({ key: a, label: a, data: historialAnos[a], cerrado: true })),
    ...(actual ? [{ key: "__actual", label: actual.ano, data: { balance: actual, resumen: { totalDest: actual.totalDest } }, cerrado: false }] : []),
  ];
  const fN = (v) => (v == null || isNaN(v)) ? "—" : Math.round(v).toLocaleString("es-AR");
  const fM = (v) => {
    if (v == null || isNaN(v)) return "—";
    if (Math.abs(v) >= 1e6) return "$" + (Math.round(v / 1e5) / 10).toLocaleString("es-AR") + " M";
    return "$" + Math.round(v).toLocaleString("es-AR");
  };
  const METRICAS = [
    { id: "totalStock",      label: "Stock total",        unit: "cab",   get: (d) => d.balance && d.balance.totalStock,      fmt: fN },
    { id: "totalDest",       label: "Destetados",         unit: "cab",   get: (d) => (d.resumen && d.resumen.totalDest),     fmt: fN },
    { id: "pctDestete",      label: "Destete",            unit: "%",     get: (d) => d.balance && d.balance.pctDestete,      fmt: (v) => v == null || isNaN(v) ? "—" : Math.round(v) + "%" },
    { id: "kgTotalAnio",     label: "Producción",         unit: "kg",    get: (d) => d.balance && d.balance.kgTotalAnio,     fmt: fN },
    { id: "kgHaAnio",        label: "Producción",         unit: "kg/ha", get: (d) => d.balance && d.balance.kgHaAnio,        fmt: fN, destak: true },
    { id: "evPorHa",         label: "Carga",              unit: "EV/ha", get: (d) => d.balance && d.balance.evPorHa,         fmt: (v) => v == null || isNaN(v) ? "—" : (Math.round(v * 100) / 100).toLocaleString("es-AR") },
    { id: "ingresoAnio",     label: "Ingreso",            unit: "$",     get: (d) => d.balance && d.balance.ingresoAnio,     fmt: fM },
    { id: "costoEst",        label: "Costo estructura",   unit: "$",     get: (d) => d.balance && d.balance.costoEst,        fmt: fM, invert: true },
    { id: "margenAnio",      label: "Margen",             unit: "$",     get: (d) => d.balance && d.balance.margenAnio,      fmt: fM },
    { id: "costoOpAnio",     label: "Costo oportunidad",  unit: "$",     get: (d) => d.balance && d.balance.costoOpAnio,     fmt: fM, invert: true },
    { id: "rendimientoReal", label: "Resultado real",     unit: "$",     get: (d) => d.balance && d.balance.rendimientoReal, fmt: fM, destak: true },
  ];
  const delta = (m, idx) => {
    if (idx === 0) return null;
    const prev = m.get(cols[idx - 1].data), cur = m.get(cols[idx].data);
    if (prev == null || cur == null || isNaN(prev) || isNaN(cur) || prev === 0) return null;
    return (cur - prev) / Math.abs(prev) * 100;
  };
  return (
    <div className="space-y-4">
      <div className="rounded-3xl p-5" style={{ background: "#fff", border: "1px solid #E6EBE5" }}>
        <div className="flex items-center gap-3 mb-1">
          <span className="w-11 h-11 flex items-center justify-center text-xl shrink-0" style={{ borderRadius: 16, background: "#E9F4EC" }}>📈</span>
          <div>
            <p className="text-lg font-bold tracking-tight" style={{ fontFamily: DISPLAY, color: "#163049" }}>Histórico — comparativa de ejercicios</p>
            <p className="text-xs" style={{ color: "#66767B" }}>Cada columna es un año ganadero. Los cerrados guardan la foto real del cierre; el año en curso se calcula en vivo.</p>
          </div>
        </div>
        {anios.length === 0 && (
          <div className="mt-4 rounded-2xl p-4 text-center" style={{ background: "#F4F7F3", border: "1px dashed #C9D6CC" }}>
            <p className="text-sm font-bold" style={{ color: "#163049" }}>Todavía no hay años cerrados para comparar.</p>
            <p className="text-xs mt-1" style={{ color: "#66767B" }}>Cuando cierres el ejercicio (botón "Cerrar año" arriba), acá vas a ver la evolución año a año: producción, destete, márgenes y resultado. Mientras tanto, esta es la foto del año en curso.</p>
          </div>
        )}
        <div className="overflow-x-auto mt-4">
          <table className="w-full text-sm" style={{ minWidth: 420 }}>
            <thead>
              <tr>
                <th className="text-left py-2 pr-3 text-[11px] font-extrabold uppercase tracking-widest" style={{ color: "#8A9A9E" }}>Indicador</th>
                {cols.map((c) => (
                  <th key={c.key} className="text-right py-2 px-3" style={{ minWidth: 130 }}>
                    <p className="font-black" style={{ fontFamily: DISPLAY, color: "#163049" }}>{c.label}</p>
                    {c.cerrado ? (
                      <div className="flex items-center justify-end gap-1.5 mt-0.5">
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full" style={{ background: "#EEF3EE", color: "#66767B" }}>Cerrado {c.data.fechaCierre || ""}</span>
                        {onVerAno && (
                          <button onClick={() => onVerAno(c.key)} className="text-[10px] font-black px-2 py-0.5 rounded-full" style={{ background: "#163D44", color: "#fff" }}>Ver</button>
                        )}
                      </div>
                    ) : (
                      <span className="inline-block text-[10px] font-black px-2 py-0.5 rounded-full mt-0.5" style={{ background: "#2F9D4E", color: "#fff" }}>En curso</span>
                    )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {METRICAS.map((m) => (
                <tr key={m.id} className="border-t" style={{ borderColor: "#EEF2EE", background: m.destak ? "#F4FAF5" : "transparent" }}>
                  <td className="py-2.5 pr-3">
                    <span className="font-bold" style={{ color: "#163049" }}>{m.label}</span>
                    <span className="text-[11px] ml-1.5" style={{ color: "#8A9A9E" }}>{m.unit}</span>
                  </td>
                  {cols.map((c, idx) => {
                    const v = m.get(c.data);
                    const d = delta(m, idx);
                    const bueno = d == null ? null : (m.invert ? d < 0 : d >= 0);
                    return (
                      <td key={c.key} className="text-right py-2.5 px-3">
                        <span className="font-black tabular-nums" style={{ fontFamily: DISPLAY, color: m.destak ? (typeof v === "number" && v < 0 ? "#D64545" : "#1F7A3D") : "#163049" }}>{m.fmt(v)}</span>
                        {d != null && (
                          <span className="block text-[10px] font-bold" style={{ color: bueno ? "#2F9D4E" : "#D64545" }}>
                            {d >= 0 ? "▲" : "▼"} {Math.abs(Math.round(d))}% vs año ant.
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {cols.some(c => c.cerrado) && (
          <div className="mt-4 pt-3 border-t" style={{ borderColor: "#EEF2EE" }}>
            <p className="text-[10px] font-black uppercase tracking-widest mb-2" style={{ color: "#8A9A9E" }}>📝 Bitácora de ejercicios</p>
            {cols.filter(c => c.cerrado).map(c => (
              <div key={c.key} className="flex items-start gap-2 py-1.5">
                <span className="text-xs font-black shrink-0" style={{ fontFamily: DISPLAY, color: "#163049", minWidth: 82 }}>{c.label}</span>
                <p className="flex-1 text-xs leading-relaxed" style={{ color: c.data.nota ? "#3D4E52" : "#B4C0C3", fontStyle: c.data.nota ? "normal" : "italic" }}>{c.data.nota || "Sin notas de este ejercicio."}</p>
                {onEditarNota && (
                  <button onClick={() => { const n = window.prompt("📝 Notas del ejercicio " + c.label + ":", c.data.nota || ""); if (n !== null) onEditarNota(c.key, n); }}
                    className="text-[10px] font-black px-2 py-1 rounded-full shrink-0" style={{ background: "#EEF3EE", color: "#163D44" }}>✏ Editar</button>
                )}
              </div>
            ))}
          </div>
        )}
        {anios.length >= 1 && (
          <p className="text-[11px] mt-3" style={{ color: "#8A9A9E" }}>Los años cerrados antes de la última actualización pueden mostrar números aproximados (se calculaban con un modelo simplificado). Desde ahora, cada cierre guarda los valores reales de la app.</p>
        )}
      </div>
    </div>
  );
}


/* ═══ Semáforo del negocio — indicadores con umbrales ganaderos ═══ */
function SemaforoNegocio({ indicadores }) {
  const COL = {
    verde:    { bg: "#E9F4EC", bd: "#9FD4AC", txt: "#1F7A3D", dot: "#2F9D4E", lab: "Bien" },
    amarillo: { bg: "#FCF6E3", bd: "#EAD79A", txt: "#8A6D12", dot: "#E0A800", lab: "Atención" },
    rojo:     { bg: "#FBEAEA", bd: "#E7A9A9", txt: "#C23B3B", dot: "#D64545", lab: "Revisar" },
    info:     { bg: "#EAF1F0", bd: "#9DBAB0", txt: "#2C5A55", dot: "#3D8B7F", lab: "Señal" },
  };
  const cnt = (e) => indicadores.filter(i => i.estado === e).length;
  return (
    <div className="space-y-4">
      <div className="rounded-3xl p-5" style={{ background: "#fff", border: "1px solid #E6EBE5" }}>
        <div className="flex items-center gap-3 mb-1">
          <span className="w-11 h-11 flex items-center justify-center text-xl shrink-0" style={{ borderRadius: 16, background: "#E9F4EC" }}>🚦</span>
          <div>
            <p className="text-lg font-bold tracking-tight" style={{ fontFamily: DISPLAY, color: "#163049" }}>Semáforo del negocio</p>
            <p className="text-xs" style={{ color: "#66767B" }}>Cómo viene tu campo, indicador por indicador. Verde = bien · Amarillo = atención · Rojo = revisar.</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 mt-3 text-xs font-black">
          <span style={{ background: COL.verde.bg, color: COL.verde.txt, padding: "4px 12px", borderRadius: 999 }}>🟢 {cnt("verde")} bien</span>
          <span style={{ background: COL.amarillo.bg, color: COL.amarillo.txt, padding: "4px 12px", borderRadius: 999 }}>🟡 {cnt("amarillo")} atención</span>
          <span style={{ background: COL.rojo.bg, color: COL.rojo.txt, padding: "4px 12px", borderRadius: 999 }}>🔴 {cnt("rojo")} revisar</span>
        </div>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {indicadores.map((ind, i) => {
          const c = COL[ind.estado] || COL.info;
          return (
            <div key={i} className=" p-4" style={{ borderRadius: 16, background: c.bg, border: "1px solid " + c.bd }}>
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="text-lg">{ind.icon}</span>
                  <p className="text-sm font-black" style={{ color: "#163049" }}>{ind.label}</p>
                </div>
                <span className="text-[10px] font-black px-2 py-0.5 rounded-full flex items-center gap-1 shrink-0" style={{ background: "#fff", color: c.txt }}>
                  <span style={{ width: 7, height: 7, borderRadius: 99, background: c.dot, display: "inline-block" }}></span>{c.lab}
                </span>
              </div>
              <p className="text-2xl font-black mt-1 leading-none" style={{ fontFamily: DISPLAY, color: c.txt }}>{ind.valor}<span className="text-sm ml-1 font-bold" style={{ color: "#8A9A9E" }}>{ind.unidad}</span></p>
              <p className="text-xs mt-1.5 leading-relaxed" style={{ color: "#3D4E52" }}>{ind.detalle}</p>
              {ind.umbral && <p className="text-[10px] mt-1.5" style={{ color: "#8A9A9E" }}>Referencia: {ind.umbral}</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MiCampo({ onVolver, onSincronizar, cria, setCria, recria, setRecria, terminacion, setTerminacion, anoGanadero, historialAnos, onCerrarAno, onReabrirAno, campoPastaje, setCampoPastaje, precioNovilloGlobal, movimientos = [], setMovimientos, onToast }) {
  const global = useGlobal();
  const [seccion,    setSeccion]    = useState("stock");
  const [subStock,   setSubStock]   = useState(null);
  const [criaTab,    setCriaTab]    = useState("rodeo");

  // ── Snapshots para deshacer por sección ──────────────────────────────────
  const [snapCria,       setSnapCria]       = useState(null);
  const [snapRecria,     setSnapRecria]     = useState(null);
  const [snapTerminacion,setSnapTerminacion]= useState(null);
  const [snapGastos,     setSnapGastos]     = useState(null);
  const [snapGlobal,     setSnapGlobal]     = useState(null);
  const [snapCampo,      setSnapCampo]      = useState(null);

  const entrarCria       = () => { setSnapCria(JSON.parse(JSON.stringify(cria)));        setSubStock("cria"); };
  const entrarRecria     = () => { setSnapRecria(JSON.parse(JSON.stringify(recria)));    setSubStock("recria"); };
  const entrarTerminacion= () => { setSnapTerminacion(JSON.parse(JSON.stringify(terminacion))); setSubStock("terminacion"); };

  const deshacerCria       = () => { if (snapCria)        { setCria(snapCria);               setSnapCria(null); } };
  const deshacerRecria     = () => { if (snapRecria)      { setRecria(snapRecria);            setSnapRecria(null); } };
  const deshacerTerminacion= () => { if (snapTerminacion) { setTerminacion(snapTerminacion);  setSnapTerminacion(null); } };
  const deshacerGastos     = () => { if (snapGastos)      { vacaStore.getState().setGastos(snapGastos);  setSnapGastos(null); } };
  const deshacerGlobal     = () => { if (snapGlobal)      { vacaStore.getState().setGlobal(snapGlobal);  setSnapGlobal(null); } };
  const deshacerCampo      = () => { if (snapCampo)       { vacaStore.getState().setCampo(snapCampo);    setSnapCampo(null); } };

  const handleSetSeccion = (id) => {
    const g = vacaStore.getState();
    if (id === "costos") {
      setSnapGastos(JSON.parse(JSON.stringify(vacaStore.getState().gastos)));
      setSnapCampo(JSON.parse(JSON.stringify(vacaStore.getState().campo)));
    }
    if (id === "rendimiento")   setSnapGlobal(JSON.parse(JSON.stringify(g.global)));
    if (id === "config")        setSnapGlobal(JSON.parse(JSON.stringify(g.global)));
    if (id === "stock")         { setSnapCria(null); setSnapRecria(null); setSnapTerminacion(null); }
    setSeccion(id);
    setSubStock(null);
  };
  const [verHistorial, setVerHistorial] = useState(false);
  const [anoViendo, setAnoViendo]   = useState(null);
  // Modal venta state

  // ── Cotizaciones globales ─────────────────────────────────────────────────
  // ── Estado del campo desde el store (persiste en Firestore) ──────────────
  const campoStore = useStore(vacaStore, s => s.campo);
  const setCampoStore = (p) => vacaStore.getState().setCampo(p);

  const dolar              = campoStore.dolar;
  const gasoil             = campoStore.gasoil;
  const setDolar           = (v) => setCampoStore({ dolar: v });
  const setGasoil          = (v) => setCampoStore({ gasoil: v });
  const hectareas          = campoStore.hectareas;
  const setHectareas       = (v) => setCampoStore({ hectareas: v });
  const gdpTernero         = campoStore.gdpTernero;
  const setGdpTernero      = (v) => setCampoStore({ gdpTernero: v });
  const gdpNovilloInv      = campoStore.gdpNovilloInv;
  const setGdpNovilloInv   = (v) => setCampoStore({ gdpNovilloInv: v });
  const gdpNovilloFaena    = campoStore.gdpNovilloFaena;
  const setGdpNovilloFaena = (v) => setCampoStore({ gdpNovilloFaena: v });
  const gdpVaquillonaDesc  = campoStore.gdpVaquillonaDesc;
  const setGdpVaquillonaDesc = (v) => setCampoStore({ gdpVaquillonaDesc: v });
  const empleados          = campoStore.empleados;
  const setEmpleados       = (fn) => setCampoStore({ empleados: typeof fn === "function" ? fn(campoStore.empleados) : fn });
  const maquinaria         = campoStore.maquinaria;
  const setMaquinaria      = (p) => setCampoStore({ maquinaria: { ...campoStore.maquinaria, ...(typeof p === "function" ? p(campoStore.maquinaria) : p) } });
  const roladoState        = campoStore.rolado;
  const setRolado          = (p) => setCampoStore({ rolado: { ...campoStore.rolado, ...(typeof p === "function" ? p(campoStore.rolado) : p) } });
  const viajesState        = campoStore.viajes;
  const setViajes          = (p) => setCampoStore({ viajes: { ...campoStore.viajes, ...(typeof p === "function" ? p(campoStore.viajes) : p) } });

  const setEmp = (i, k) => (v) => setEmpleados(prev => prev.map((e, idx) => idx === i ? {...e, [k]: v} : e));

  const usd = (pesos) => pesos > 0 ? `U$D ${fmt(Math.round(pesos / dolar))}` : "—";

  // Si estamos viendo un año histórico, usar esos datos (read-only)
  const stockActivo = anoViendo ? historialAnos[anoViendo] : null;
  const criaDatos       = stockActivo ? stockActivo.cria       : cria;
  const reciaDatos      = stockActivo ? stockActivo.recria     : recria;
  const terminacionDatos = stockActivo ? stockActivo.terminacion : terminacion;
  const setCriaActiva   = anoViendo ? () => {} : setCria;
  const setRecriaActiva = anoViendo ? () => {} : setRecria;

  // Venta/compra mueve el stock (revertir=true al borrar el movimiento). Mapeo por categoría.
  const aplicarStockMovimiento = (mov, revertir = false) => {
    const clamp = (x) => Math.max(0, x);
    lineasMov(mov).forEach((linea) => {
    const cab = Number(linea?.cab) || 0;
    if (!cab) return;
    const sVenta  = revertir ? +cab : -cab;   // venta saca al crear, devuelve al borrar
    const sCompra = revertir ? -cab : +cab;   // compra pone al crear, saca al borrar
    switch (linea.tipoId) {
      case "venta-novillos":  setRecriaActiva(p => ({ ...p, novillos: clamp((p.novillos ?? 0) + sVenta) })); break;
      case "venta-vacas":     setCriaActiva(p => ({ ...p, vacaCut: clamp((p.vacaCut ?? 0) + sVenta) })); break;
      case "venta-terneros":  setRecriaActiva(p => ({ ...p, ternerosLiquidaMachos: clamp((p.ternerosLiquidaMachos ?? 0) + sVenta) })); break;
      case "compra-terneros": setRecriaActiva(p => ({ ...p, ternerosCompraMachos: clamp((p.ternerosCompraMachos ?? 0) + sCompra) })); break;
      case "compra-novillos": setTermActiva(p => ({ ...p, novillosCampo: clamp((p.novillosCampo ?? 0) + sCompra) })); break;
      default: break;
    }
    });
  };
  const setTermActiva   = anoViendo ? () => {} : setTerminacion;

  // ── Helpers para ciclos de parición ──────────────────────────────────────
  const ciclos = criaDatos.ciclos ?? [{
    id: "ciclo_legacy",
    servicio: "primavera",
    paricionMes: criaDatos.paricionMes ?? 9,
    paricionAnio: criaDatos.paricionAnio ?? new Date().getFullYear() - 1,
    mesesDestete: criaDatos.mesesDestete ?? 6,
    pctPreniez: criaDatos.pctPreniez ?? 85,
    pctDestete: criaDatos.pctDestete ?? 75,
    pesoDesteteKg: criaDatos.pesoDesteteKg ?? 187,
    ternerosAlPie: totalTernerosAlPie ?? 0,
    estado: (totalTernerosAlPie ?? 0) > 0 ? "al_pie" : "al_pie",
    ternerosDestetados: criaDatos.ternerosDestetados ?? 0,
    fechaDesteReal: null,
  }];

  // Compatibilidad con código viejo que usa estas variables
  const paricionMes  = ciclos[0]?.paricionMes  ?? 9;
  const paricionAnio = ciclos[0]?.paricionAnio ?? new Date().getFullYear() - 1;
  const mesesDestete = ciclos[0]?.mesesDestete ?? 6;
  // gdpTernero ya definido arriba desde campoStore

  // Total terneros al pie (suma de todos los ciclos)
  const totalTernerosAlPie = ciclos.reduce((s, c) => s + (c.ternerosAlPie ?? 0), 0);

  // Total terneros destetados (para rendimiento — solo ciclos estado "destetado")
  const totalTernerosDestetados = ciclos
    .filter(c => c.estado === "destetado")
    .reduce((s, c) => s + (c.ternerosDestetados ?? 0), 0);

  // Peso destete promedio ponderado
  const pesoDestete2 = ciclos.length > 0
    ? Math.round(ciclos.reduce((s, c) => s + (c.pesoDesteteKg ?? 187) * (c.ternerosDestetados || c.ternerosAlPie || 1), 0)
        / ciclos.reduce((s, c) => s + (c.ternerosDestetados || c.ternerosAlPie || 1), 0))
    : (criaDatos.pesoDesteteKg ?? 187);

  // ── CRÍA INVERTIDA: los % se DERIVAN de las cantidades reales cargadas ──────
  // El productor carga los terneros (nacidos / a destetar) y los destetados; la
  // app calcula % preñez y % destete. Se persisten en el store para que las
  // proyecciones (cerrar año, recría, etc.) usen números reales.
  const madresParicion       = (criaDatos.vacas || 0) + (criaDatos.vaquillonas1 ?? criaDatos.vaquillonas ?? 0) + (criaDatos.vaquillonas2 || 0);
  const totalDestetadosReal  = ciclos.reduce((s, c) => s + (c.ternerosDestetados ?? 0), 0);
  const nacidosTotales       = totalTernerosAlPie + totalDestetadosReal;
  // % Preñez NO sale de los terneros al pie (ese servicio ya pasó). Sale de los TACTOS.
  const _tactosCria          = criaDatos.diagnosticos ?? [];
  const _totRevTactos        = _tactosCria.reduce((s, t) => s + (t.vacasRevisadas || 0), 0);
  const _totPrenTactos       = _tactosCria.reduce((s, t) => s + (t.preniadas || 0), 0);
  const pctPreniezAgg        = _totRevTactos > 0 ? Math.round(_totPrenTactos / _totRevTactos * 100) : null; // null = sin datos
  // ── Timeline del tacto: a qué parición apunta y cuándo se sabría su destete ──
  const _MESES_TL = ["ene","feb","mar","abr","may","jun","jul","ago","sep","oct","nov","dic"];
  const _tactoPariciones = [...new Set(_tactosCria.map((t) => {
    const ms = SERVICIOS_DIAG[t.servicio]?.mesServ ?? 10;
    const parRaw = ms + 9;
    return (t.anioServicio ?? new Date().getFullYear()) + Math.floor(parRaw / 12);
  }))].sort();
  const _tactoParicionLabel = _tactoPariciones.length ? _tactoPariciones.join(" y ") : null;
  const _tactoDesteteLabel = (() => {
    if (!_tactosCria.length) return null;
    const t = _tactosCria[_tactosCria.length - 1];
    const ms = SERVICIOS_DIAG[t.servicio]?.mesServ ?? 10;
    const parRaw = ms + 9;
    const parAnio = (t.anioServicio ?? new Date().getFullYear()) + Math.floor(parRaw / 12);
    const desRaw = (parRaw % 12) + 7;
    return `${_MESES_TL[desRaw % 12]} ${parAnio + Math.floor(desRaw / 12)}`;
  })();
  // % Destete = destetados ÷ nacidos (los terneros que tenías al pie)
  const pctDesteteAgg        = nacidosTotales > 0 ? Math.round(totalDestetadosReal / nacidosTotales * 100) : 0;

  useEffect(() => {
    if (anoViendo) return; // no escribir sobre años históricos
    const cic = criaDatos.ciclos ?? [];
    const tactos = criaDatos.diagnosticos ?? [];
    let ciclosChanged = false;
    const nuevosCiclos = cic.map((c) => {
      const nacC = (c.ternerosAlPie || 0) + (c.ternerosDestetados || 0);
      const deC  = nacC > 0 ? Math.round((c.ternerosDestetados || 0) / nacC * 100) : 0;
      const tl   = tactos.find((t) => t.id === c.origenTacto);
      const prC  = (tl && tl.vacasRevisadas > 0) ? Math.round((tl.preniadas || 0) / tl.vacasRevisadas * 100) : (c.pctPreniez ?? 0);
      if (c.pctDestete !== deC || c.pctPreniez !== prC) { ciclosChanged = true; return { ...c, pctDestete: deC, pctPreniez: prC }; }
      return c;
    });
    const newPreniez = pctPreniezAgg != null ? pctPreniezAgg : (criaDatos.pctPreniez ?? 0);
    const aggChanged = (criaDatos.pctPreniez ?? -1) !== newPreniez || (criaDatos.pctDestete ?? -1) !== pctDesteteAgg;
    if (ciclosChanged || aggChanged) {
      setCriaActiva((p) => ({ ...p, pctPreniez: newPreniez, pctDestete: pctDesteteAgg, ...(ciclosChanged ? { ciclos: nuevosCiclos } : {}) }));
    }
  }, [criaDatos, anoViendo, pctPreniezAgg, pctDesteteAgg]);

  // ── Costos estructura detallados ──────────────────────────────────────────
  const costoMensualEmpleado = (e) => {
    const bruto = e.sueldo * e.cantidad;
    const cs    = bruto * (e.cargasSociales / 100);
    const ag    = e.aguinaldo ? bruto / 12 : 0;
    return bruto + cs + ag + e.premio * e.cantidad;
  };
  const totalEmpleadosMes  = empleados.reduce((a, e) => a + costoMensualEmpleado(e), 0);
  const costoMaqMes        = maquinaria.tractores * maquinaria.mantenimientoMes;
  const costoGasoilRolado  = roladoState.hectareas * roladoState.litrosGasoilHa * gasoil;
  const costoSiembra       = roladoState.siembraHa * roladoState.costoSiembraHa;
  const costoRoladoAnual   = costoGasoilRolado + costoSiembra;
  const costoRoladoMes     = costoRoladoAnual / 12;
  const litrosTotalesMes   = viajesState.viajesAlMes * viajesState.kmPorViaje * (viajesState.litrosCada100 / 100);
  const costoViajesMes     = litrosTotalesMes * gasoil;

  const totalStockCampo = criaDatos.vacas + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0) + (criaDatos.vaquillonas2??0) + totalTernerosAlPie + criaDatos.toros
    + (criaDatos.vacias ?? 0) + (criaDatos.vacaCut??0) + (criaDatos.vaqRechazo??0)
    + reciaDatos.ternerosLiquidaMachos + reciaDatos.ternerosLiquidaHembras + reciaDatos.ternerosCompraMachos + reciaDatos.ternerosCompraHembras + reciaDatos.novillos
    + (reciaDatos.vaquillonaRecria??0) + (reciaDatos.mej??0) + (reciaDatos.machosEnteros??0)
    + terminacionDatos.novillosCampo + terminacionDatos.novillosFeedlot
    + (terminacionDatos.mejTerminacion??0) + (terminacionDatos.vacaEngorde??0) + (terminacionDatos.vaqEngorde??0);

  // ── Movimientos del año ───────────────────────────────────────────────────
  const movimientosAnio = movimientos.filter(m => m.anoGanadero === anoGanadero || !m.anoGanadero);
  const ventas   = movimientosAnio.filter(m => m.tipo === "venta");
  const compras  = movimientosAnio.filter(m => m.tipo === "compra");
  const kgVendidosTotal  = ventas.reduce((s, m) => s + kgDeMov(m), 0);
  const kgCompradosTotal = compras.reduce((s, m) => s + kgDeMov(m), 0);
  const ingresoVentas    = ventas.reduce((s, m) => s + pesosDeMov(m), 0);
  const costoCompras     = compras.reduce((s, m) => s + pesosDeMov(m), 0);

  // Deshacer un movimiento registrado (revierte el efecto y lo saca del log)
  const deshacerMovimiento = (mov) => {
    if (!mov) return;
    if (mov.accion === "destete-recria") {
      setRecriaActiva(p => ({
        ...p,
        ternerosLiquidaMachos:  Math.max(0, (p.ternerosLiquidaMachos  ?? 0) - (mov.machos     ?? 0)),
        vaquillonaRecria:       Math.max(0, (p.vaquillonaRecria       ?? 0) - (mov.hembrasRep ?? 0)),
        ternerosLiquidaHembras: Math.max(0, (p.ternerosLiquidaHembras ?? 0) - (mov.hembrasVta ?? 0)),
      }));
      setCriaActiva(p => ({
        ...p,
        ciclos: (p.ciclos ?? []).map(c => (mov.cicloId != null && c.id === mov.cicloId) ? {
          ...c,
          ternerosAlPieMachos:  (c.ternerosAlPieMachos  ?? 0) + (mov.machos  ?? 0),
          ternerosAlPieHembras: (c.ternerosAlPieHembras ?? 0) + (mov.hembras ?? 0),
          ternerosAlPie:        (c.ternerosAlPie ?? 0) + (mov.machos ?? 0) + (mov.hembras ?? 0),
          ternerosDestetados:   Math.max(0, (c.ternerosDestetados ?? 0) - ((mov.machos ?? 0) + (mov.hembras ?? 0))),
          machosDestetados:     Math.max(0, (c.machosDestetados ?? 0) - (mov.machos  ?? 0)),
          hembrasDestetadas:    Math.max(0, (c.hembrasDestetadas ?? 0) - (mov.hembras ?? 0)),
          estado: "al_pie",
          transferidoRecria: false,
        } : c),
      }));
      onToast?.("↩ Destete deshecho — los terneros volvieron al pie y salieron de Recría.", "info");
    }
    setMovimientos(prev => prev.filter(x => x.id !== mov.id));
  };

  // ── EV/ha — Equivalente Vaca por hectárea ─────────────────────────────────
  // Coeficientes EV estándar (INTA): vaca cría con ternero = 1, toro = 1.3,
  // vaquillona reposición = 0.85, novillo terminación = 1.0, ternero destetado = 0.55
  const totalEV = (criaDatos.vacas ?? 0) * 1.0
    + ((criaDatos.vaquillonas1??criaDatos.vaquillonas??0) + (criaDatos.vaquillonas2??0)) * 0.85
    + (criaDatos.toros ?? 0) * 1.3
    + (totalTernerosAlPie ?? 0) * 0.55
    + (criaDatos.vacias ?? 0) * 1.0
    + (reciaDatos.ternerosLiquidaMachos ?? 0) * 0.7
    + (reciaDatos.ternerosLiquidaHembras ?? 0) * 0.7
    + (reciaDatos.ternerosCompraMachos ?? 0) * 0.7
    + (reciaDatos.ternerosCompraHembras ?? 0) * 0.7
    + (reciaDatos.novillos ?? 0) * 0.95
    + (terminacionDatos.novillosCampo ?? 0) * 1.0;
  // EV en feedlot no cuenta porque no consume del campo

  // ── EV pastaje — animales de terceros que pastan en el campo ─────────────
  const EV_CAT = { vacas: 1.0, vaquillonas: 0.85, toros: 1.3, terneros: 0.55, terneras: 0.55, recria: 0.7 };
  const evPastaje = (campoPastaje?.tropas ?? []).reduce((s, t) => {
    const cab = t.cabActual ?? t.cab ?? 0;
    const ev  = EV_CAT[t.cat] ?? 0.7;
    return s + cab * ev;
  }, 0);

  const evTotal   = totalEV + evPastaje;
  const evPorHa   = hectareas > 0 ? evTotal  / hectareas : 0;
  const evPropHa  = hectareas > 0 ? totalEV  / hectareas : 0;
  const evPastHa  = hectareas > 0 ? evPastaje / hectareas : 0;

  // ── Sanidad — costo $/mes ─────────────────────────────────────────────────
  const sanidadAnual = totalStockCampo * (campoStore.sanidadPorCabAnio ?? 40000);
  const sanidadMes   = sanidadAnual / 12;

  // ── Costo de oportunidad del capital invertido en hacienda ───────────────
  const valorRodeo = totalStockCampo * (global.valorCabPromedio ?? 1500000);
  // Tasa USD anual → convertir a pesos vía dólar y aplicar
  const costoOportunidadAnual = valorRodeo * ((global.tasaOportunidadUSD ?? 5) / 100);
  const costoOportunidadMes   = costoOportunidadAnual / 12;

  // ── Margen bruto por actividad ────────────────────────────────────────────
  // Cría: produce terneros para destete, ingreso = peso destete × cab × precio nov × factor
  const precioNovKg     = global.precioNovilloInmag ?? 1800;
  const precioNovInvKg  = global.precioNovilloInvernada ?? precioNovKg;  // novillo invernada (salida recría). Default = novillo gordo hasta setear.
  const precioInvKg     = global.precioInvernada    ?? 1600;  // terneros/invernada
  // Terneros destetados reales vs proyección:
  const cabDestetados = totalTernerosDestetados > 0
    ? totalTernerosDestetados   // hay ciclos ya destetados → usar real
    : totalTernerosAlPie > 0
      ? 0                        // hay terneros al pie sin destetar → ingreso = 0
      : Math.round((criaDatos.vacas + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0) + (criaDatos.vaquillonas2??0)) * ((ciclos[0]?.pctDestete ?? criaDatos.pctDestete ?? 75) / 100)); // proyección
  // pesoDestete2 ya definido arriba desde ciclos // kg al destete — editable en Stock → Cría
  const ingresoCria     = cabDestetados * pesoDestete2 * precioInvKg;   // terneros al destete → precio invernada

  // Recría: produce novillos invernada, ingreso = peso × cab × precio invernada
  const cabRecriaSale   = Math.round((reciaDatos.ternerosLiquidaMachos + reciaDatos.ternerosCompraMachos + reciaDatos.novillos + (reciaDatos.machosEnteros ?? 0)) * (1 - (reciaDatos.pctMortandadRecria ?? 2) / 100));
  const pesoRecria      = 320; // promedio salida recría
  const ingresoRecria   = cabRecriaSale * pesoRecria * precioNovInvKg;  // novillos invernada → precio novillo invernada

  // Terminación: cab × peso final × precio
  const cabTermSale     = (terminacionDatos.novillosCampo ?? 0) + (terminacionDatos.novillosFeedlot ?? 0);
  const pesoTerm        = terminacionDatos.pesoPromedioKg ?? 420;
  const ingresoTerm     = cabTermSale * pesoTerm * precioNovKg;

  // Costos asignados (proporcional al stock de cada actividad)
  const cabCria  = (criaDatos.vacas + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0) + (criaDatos.vaquillonas2??0) + criaDatos.toros + totalTernerosAlPie + (criaDatos.vacias ?? 0) + (criaDatos.vacaCut??0) + (criaDatos.vaqRechazo??0));
  const cabRec   = reciaDatos.ternerosLiquidaMachos + reciaDatos.ternerosLiquidaHembras + reciaDatos.ternerosCompraMachos + reciaDatos.ternerosCompraHembras + reciaDatos.novillos + (reciaDatos.vaquillonaRecria??0) + (reciaDatos.mej??0) + (reciaDatos.machosEnteros??0);
  const cabTerm  = cabTermSale + (terminacionDatos.mejTerminacion??0) + (terminacionDatos.vacaEngorde??0) + (terminacionDatos.vaqEngorde??0);
  const totalCabAct = Math.max(1, cabCria + cabRec + cabTerm);
  const costoTotalAnual = (totalEmpleadosMes + costoMaqMes + costoRoladoMes + costoViajesMes + sanidadMes) * 12;
  const costoCriaAnual  = costoTotalAnual * (cabCria / totalCabAct);
  const costoRecAnual   = costoTotalAnual * (cabRec  / totalCabAct);
  const costoTermAnual  = costoTotalAnual * (cabTerm / totalCabAct);
  // Terminación suma costo de comida y hotelería específico
  const costoFeedlotAnual = (terminacionDatos.novillosFeedlot ?? 0) * ((terminacionDatos.costoComidaDia ?? 0) + (terminacionDatos.costoHoteleriaDia ?? 0)) * 365;

  // ── Ingreso pastaje (debe calcularse ANTES del margen bruto) ─────────────
  const periodosPastaje = campoPastaje?.periodos ?? [];
  const cobrosPastaje   = periodosPastaje.filter(p => p.tipo === "cobro-periodo" && (p.anoGanadero === anoGanadero || !p.anoGanadero));
  const ingresoPastaje  = cobrosPastaje.reduce((s, p) => s + (p.totalPesos ?? p.pesos ?? 0), 0);
  const kgPastaje       = cobrosPastaje.reduce((s, p) => s + (p.kgTotal ?? 0), 0);
  const cabPastaje      = campoPastaje?.tropas?.reduce((s, t) => s + (t.cabActual ?? t.cab ?? 0), 0) ?? 0;

  // ── Kg reales producidos por tropas de pastaje en el campo ───────────────
  // Solo terneros (cat=terneras) y recría (cat=recria) generan carne en el campo
  // Fórmula: cab × gdpEstimado × días en campo
  const hoyStr = hoyLocalISO();
  const tropas = campoPastaje?.tropas ?? [];
  const diasEntrePast = (desde, hasta) => {
    if (!desde) return 0;
    const d1 = new Date(desde); const d2 = new Date(hasta ?? hoyStr);
    return Math.max(0, Math.round((d2 - d1) / 86400000));
  };
  const kgPastajeProducidos = tropas
    .filter(t => tropaGanaPeso(t))
    .reduce((s, t) => {
      const cab  = t.cabActual ?? t.cab ?? 0;
      const gdp  = parseFloat(t.gdpEstimado ?? (t.cat === "terneras" || t.cat === "terneros" ? 0.6 : 0.5)) || 0;
      const dias = diasEntrePast(t.fechaIngreso, hoyStr);
      return s + cab * gdp * dias;
    }, 0);
  const kgHaPastaje = hectareas ? Math.round(kgPastajeProducidos / hectareas) : 0;

  // ── Reposicion recria (ANTES del margen bruto) ─────────────────────────
  const cabCompradasRecria  = (reciaDatos.ternerosCompraMachos ?? 0) + (reciaDatos.ternerosCompraHembras ?? 0); // derivado: comprados = machos + hembras comprados
  const precioCompraRecria  = reciaDatos.precioCompraKgRecria ?? 0;
  const pesoEntradaRecria   = reciaDatos.pesoEntradaRecria   ?? 180;
  // Costo compra externa: cab × kg entrada × precio compra
  const costoReposicionExterna = cabCompradasRecria * pesoEntradaRecria * precioCompraRecria;
  // Costo terneros propios del destete (los que no se vendieron, se mandan a recría)
  const cabPropiaRecria = Math.max(0, cabRecriaSale - cabCompradasRecria);
  const costoReposicionPropia  = cabPropiaRecria * pesoDestete2 * precioInvKg;
  // Total costo reposición = lo que pagaste para tener los animales que vas a vender este año
  const costoReposicionTotal   = costoReposicionExterna + costoReposicionPropia;


  // ── Exportación — Cuota Hilton y UE 481 ──────────────────────────────────
  const dolarExp    = global.dolar ?? 1395; // dólar oficial para liquidación exportaciones
  const retencion   = (global.retencionCarne ?? 5) / 100; // derechos exportación (novillo). Editable en Cotizaciones.
  const retencionPct = global.retencionCarne ?? 5;

  // Hilton
  const cabHilton   = terminacionDatos.novillosHilton ?? 0;
  const hiltonPesoFinal = (terminacionDatos.hiltonPesoEntrada ?? 380) + (terminacionDatos.hiltonDias ?? 120) * (terminacionDatos.hiltonGdp ?? 0.7);
  const hiltonKgRes     = hiltonPesoFinal * (terminacionDatos.hiltonRendRes ?? 60) / 100;
  const hiltonPrecioUSD = (terminacionDatos.hiltonPrecioUSDton ?? 8000) / 1000; // USD/kg res
  const hiltonIngresoUSD = cabHilton * hiltonKgRes * hiltonPrecioUSD * (1 - retencion);
  const hiltonIngresoPesos = hiltonIngresoUSD * dolarExp;
  const hiltonCostoPasto   = cabHilton * (terminacionDatos.hiltonCostoPasto ?? 0) * ((terminacionDatos.hiltonDias ?? 120) / 30);
  const hiltonCostoCert    = cabHilton * (terminacionDatos.hiltonCertSenasa ?? 5000);
  const hiltonCostoTotal   = hiltonCostoPasto + hiltonCostoCert;
  const hiltonMargen       = hiltonIngresoPesos - hiltonCostoTotal;

  // UE 481
  const cabUE481    = terminacionDatos.novillosUE481 ?? 0;
  const ue481PesoFinal = (terminacionDatos.ue481PesoEntrada ?? 340) + (terminacionDatos.ue481Dias ?? 100) * (terminacionDatos.ue481Gdp ?? 1.1);
  const ue481KgRes     = ue481PesoFinal * (terminacionDatos.ue481RendRes ?? 58) / 100;
  const ue481PrecioUSD = (terminacionDatos.ue481PrecioUSDton ?? 7000) / 1000;
  const ue481IngresoUSD  = cabUE481 * ue481KgRes * ue481PrecioUSD * (1 - retencion);
  const ue481IngresoPesos = ue481IngresoUSD * dolarExp;
  const ue481CostoRacion  = cabUE481 * (terminacionDatos.ue481RacionKgDia ?? 8) * (terminacionDatos.ue481Dias ?? 100) * ((terminacionDatos.ue481PrecioRacionTon ?? 80000) / 1000);
  const ue481CostoHotel   = cabUE481 * (terminacionDatos.ue481Hoteleria ?? 0) * (terminacionDatos.ue481Dias ?? 100);
  const ue481CostoCert    = cabUE481 * (terminacionDatos.ue481CertSenasa ?? 8000);
  const ue481CostoTotal   = ue481CostoRacion + ue481CostoHotel + ue481CostoCert;
  const ue481Margen       = ue481IngresoPesos - ue481CostoTotal;

  const ingresoExport  = hiltonIngresoPesos + ue481IngresoPesos;
  const costoExport    = hiltonCostoTotal + ue481CostoTotal;
  const margenExport   = hiltonMargen + ue481Margen;


  // ── MARGEN BRUTO — costos directos por actividad ─────────────────────────
  const sanidadCria     = cabCria * (campoStore.sanidadPorCabAnio ?? 40000);
  const sanidadRec      = cabRec  * (campoStore.sanidadPorCabAnio ?? 40000);
  const sanidadTerm     = cabTerm * (campoStore.sanidadPorCabAnio ?? 40000);
  const margenBrutoCria = ingresoCria - sanidadCria;
  const margenBrutoRec  = ingresoRecria - costoReposicionTotal - sanidadRec;
  const margenBrutoTerm = ingresoTerm - costoFeedlotAnual - sanidadTerm;
  // Devengado de pastaje hasta hoy (kg × precio novillo) — incluye lo cobrado + lo pendiente
  const precioNovPastaje = (campoPastaje?.precioNov || precioNovilloGlobal || 4300);
  const hoyPast = hoyLocalISO();
  const diasEntrePast2 = (desde, hasta) => {
    if (!desde) return 0;
    const parse = s => { const [y,m,d] = String(s).slice(0,10).split("-").map(Number); return new Date(y,m-1,d); };
    return Math.max(0, Math.floor((parse(hasta) - parse(desde)) / 86400000));
  };
  const kgDevengadosPastaje = (campoPastaje?.tropas ?? []).reduce((s, t) => {
    const cab  = t.cabActual ?? t.cab ?? 0;
    const kgM  = (campoPastaje?.precios ?? {})[t.cat] ?? 6;
    const desde = t.ultimoCobro || t.fechaIngreso;
    const dias = diasEntrePast2(desde, hoyPast);
    // Los que ya salieron en este período cobran sus días (tramos de egreso)
    const kgSalidos = (t.tramosEgreso || [])
      .filter(te => te.fecha >= desde && te.fecha <= hoyPast)
      .reduce((a, te) => a + (te.kgTramo ?? 0), 0);
    return s + cab * kgM * (dias / 30) + kgSalidos;
  }, 0);
  const devengadoPastajeHoy = kgDevengadosPastaje * precioNovPastaje;
  // Kg de pastaje devengados del año (cobrados + por cobrar) — para el rendimiento del campo
  const kgPastajeDevengadoAnio = Math.round(kgPastaje + kgDevengadosPastaje);
  const kgHaPastajeDeveng = hectareas ? Math.round(kgPastajeDevengadoAnio / hectareas) : 0;
  const margenBrutoPastaje = ingresoPastaje + devengadoPastajeHoy;
  // margenBrutoExport se calcula más abajo, después de definir margenExport
  // Si precio > 0, hay compra externa. Si = 0, son del destete propio (costo = precio invernada)
  // ── MARGEN BRUTO TOTAL — ahora que margenExport está definido ─────────────
  const margenBrutoExport = margenExport;
  const margenBrutoTotal  = margenBrutoCria + margenBrutoRec + margenBrutoTerm + margenBrutoPastaje + margenBrutoExport;

  // ── CASCADA ECONÓMICA — todo en orden correcto ─────────────────────────────
  const costoEstructuraAnual = costoTotalAnual;
  const amortMejoras    = campoStore.amorMejoras ?? 0;
  const amortHacienda   = campoStore.amorHaciendaReproductora ?? 0;
  const amortMaquinaria = campoStore.amorMaquinaria ?? 0;
  const amortTotal      = amortMejoras + amortHacienda + amortMaquinaria;
  // Gastos de comercialización (comisión + flete + guías) sobre ventas de hacienda (no pastaje)
  const pctComercial    = global.pctComercializacion ?? 4;
  const gastoComercial  = Math.round((ingresoCria + ingresoRecria + ingresoTerm + ingresoExport) * pctComercial / 100);
  const ebitda          = margenBrutoTotal - costoEstructuraAnual - gastoComercial;
  const ebit            = ebitda - amortTotal;
  const ingresosTotales = ingresoCria + ingresoRecria + ingresoTerm + ingresoPastaje + ingresoExport;
  const pctIIBB         = campoStore.pctIIBB ?? 3;
  const pctGanancias    = campoStore.pctGanancias ?? 35;
  const iibbEstimado    = ingresosTotales * (pctIIBB / 100);
  const inmobiliario    = campoStore.inmobiliarioAnual ?? 0;
  const tasas           = campoStore.tasasAnuales ?? 0;
  const gananciasBase   = Math.max(0, ebit - iibbEstimado - inmobiliario - tasas);
  const gananciasEstimado = gananciasBase * (pctGanancias / 100);
  const impuestosTotal  = iibbEstimado + inmobiliario + tasas + gananciasEstimado;
  const margenNeto      = ebit - impuestosTotal;
  // Costo de oportunidad de la tierra (alquiler equivalente de la zona, en kg novillo/ha/año)
  const alquilerKgHa    = global.alquilerKgHaAnio ?? 0;
  const costoTierraAnual = Math.round(alquilerKgHa * hectareas * precioNovKg);
  const margenNetoReal  = margenNeto - costoOportunidadAnual - costoTierraAnual;

  // Aliases para compatibilidad
  const margenTotal = margenBrutoTotal;
  const margenCria  = margenBrutoCria;
  const margenRec   = margenBrutoRec;
  const margenTerm  = margenBrutoTerm;

  const totalCostosMes = totalEmpleadosMes + costoMaqMes + costoRoladoMes + costoViajesMes + sanidadMes;
  const costoPorCabMes = totalStockCampo > 0 ? Math.round(totalCostosMes / totalStockCampo) : 0;

  const feedlotMes = terminacionDatos.novillosFeedlot * (terminacionDatos.costoComidaDia + terminacionDatos.costoHoteleriaDia) * 30;

  const datosSync = {
    cantidad: (criaDatos.vacas||0) + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0),
    pctDestete: pctDesteteAgg,
    pesoTerneroDestetado: Math.round(pesoDestete2 || 187),
    anosVidaUtil: 6,
  };

  // ── Rendimiento kg/ha — usa datos de Cría + GDP ──────────────────────────
  const MESES_ES = ["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
  const hoy = new Date();

  // Todo lo demás viene de criaDatos (sincronizado con Stock → Cría)
  // Auto-corregir año de parición: si el destete calculado está a más de 180 días,
  // el año probablemente está mal — restar 1 año automáticamente
  const meseDestete   = ciclos[0]?.mesesDestete ?? 6;
  const pctMachos     = criaDatos.pctMachos    ?? 50;
  const pctReposicion = criaDatos.pctReposicion ?? 30;
  const pctPreniez    = ciclos[0]?.pctPreniez   ?? 85;
  const pctDestete    = ciclos[0]?.pctDestete   ?? 75;
  const mortCria     = (criaDatos.pctMortandadCria  ?? 2) / 100;
  const mortRecria   = (reciaDatos.pctMortandadRecria  ?? 2) / 100;
  const mortFeedlot  = (terminacionDatos.pctMortandadFeedlot ?? 2) / 100;

  // Meses desde parición hasta cierre 30/jun
  const mesesHastaCierre = calcMesesHastaJunio(paricionMes, paricionAnio);
  const mesesDesteteHastaCierre = Math.max(0, mesesHastaCierre - meseDestete);

  // Pesos de nacimiento / destete base
  const pesoNacimiento  = 35;   // kg al nacer
  const pesoDestete     = Math.round(pesoNacimiento + meseDestete * 30 * gdpTernero);

  // Peso al cierre del año (30/jun) desde el destete
  const pesoTerneroAlCierre    = Math.round(pesoDestete + mesesDesteteHastaCierre * 30 * gdpTernero);
  const pesoNovilloInvAlCierre = Math.round(pesoDestete + mesesHastaCierre * 30 * gdpNovilloInv);
  const pesoNovilloFaenaAlCierre = terminacionDatos.pesoPromedioKg > 0 ? terminacionDatos.pesoPromedioKg : Math.round(pesoDestete + mesesHastaCierre * 30 * gdpNovilloFaena);
  const pesoVaquillonaAlCierre = Math.round(pesoDestete + mesesDesteteHastaCierre * 30 * gdpVaquillonaDesc);

  // Cabezas por categoría
  // ── Cálculo con preñez, destete y mortandad ──────────────────────────────
  const madresCria         = (criaDatos.vacas || 0) + (criaDatos.vaquillonas1 ?? criaDatos.vaquillonas ?? 0) + (criaDatos.vaquillonas2 ?? 0);
  const preñadasCalc       = Math.round(madresCria * pctPreniez / 100);
  const ternNacidos        = Math.round(preñadasCalc * 1.0); // 1 ternero por preñada
  const ternNacidosVivos   = Math.round(ternNacidos * (1 - mortCria));
  const totalDestete       = Math.round(ternNacidosVivos * pctDestete / 100);
  const machosDest         = Math.round(totalDestete * pctMachos / 100);
  const hembrasDest        = totalDestete - machosDest;
  const hembrasReposicion  = Math.round(hembrasDest * pctReposicion / 100);
  const hembrasVenta       = hembrasDest - hembrasReposicion;

  // Aplicar mortandad recría a los animales en recría
  const cabVacasDescarte   = criaDatos.vacias || 0;
  const machosRecriaVivos  = Math.round((reciaDatos.ternerosLiquidaMachos + reciaDatos.ternerosCompraMachos) * (1 - mortRecria));
  const cabTernerosInv     = machosRecriaVivos;
  const cabNovillosInv     = Math.round(reciaDatos.novillos * (1 - mortRecria));
  // Novillos faena con mortandad feedlot
  const cabNovillosFaena   = Math.round(terminacionDatos.novillosCampo * (1 - mortRecria)) + Math.round(terminacionDatos.novillosFeedlot * (1 - mortFeedlot));
  // Vaquillonas descarte:
  // De las hembras en recría (ternerosLiquidaHembras), el % que NO va a reposición → venta
  // Más las hembras nuevas del destete que no van a reposición (hembrasVenta)
  const hembrasRecriaSale  = Math.round(reciaDatos.ternerosLiquidaHembras * (1 - pctReposicion / 100));
  const cabVaquillonaDesc  = Math.round((hembrasRecriaSale + hembrasVenta) * (1 - mortRecria));

  // Pesos de venta calculados (GDP × meses)
  const pVacaDescarte      = criaDatos.pesoVacaDescarte ?? 380;
  const pTerneroInvernada  = pesoTerneroAlCierre;
  const pNovilloInvernada  = pesoNovilloInvAlCierre;
  const pNovilloFaena      = pesoNovilloFaenaAlCierre;
  const pVaquillonaDesc    = pesoVaquillonaAlCierre;

  // kg totales por categoría
  const kgVacasDescarte    = cabVacasDescarte   * pVacaDescarte;
  const kgTernerosInv      = cabTernerosInv     * pTerneroInvernada;
  const kgNovillosInv      = cabNovillosInv     * pNovilloInvernada;
  const kgNovillosFaena    = cabNovillosFaena   * pNovilloFaena;
  const kgVaquillonaDesc   = cabVaquillonaDesc  * pVaquillonaDesc;
  // Kg comprados (entraron de afuera, no los produjo el campo) → se restan para el rendimiento neto
  const kgCompradosRecria  = Math.round(cabCompradasRecria * pesoEntradaRecria);
  const kgTotalAct         = kgVacasDescarte + kgTernerosInv + kgNovillosInv + kgNovillosFaena + kgVaquillonaDesc + Math.round(kgVendidosTotal) - kgCompradosRecria - Math.round(kgCompradosTotal);
  const kgHaAct            = hectareas > 0 ? Math.round(kgTotalAct / hectareas) : 0;

  // Proyección año siguiente — con GDP proyectada 12 meses completos
  const pesoTernProx       = Math.round(pesoDestete + 12 * 30 * gdpTernero);
  const pesoNovInvProx     = Math.round(pesoDestete + 18 * 30 * gdpNovilloInv);
  const pesoNovFaenaProx   = Math.round(pesoDestete + 24 * 30 * gdpNovilloFaena);
  const pesoVaqProx        = Math.round(pesoDestete + 18 * 30 * gdpVaquillonaDesc);

  const comprasProx        = reciaDatos.ternerosCompraMachos;
  const novillosFaenaProx  = reciaDatos.novillos + comprasProx;
  const ternerosInvProx    = machosDest;
  const vaquillonaDescProx = hembrasVenta;
  const vacasDescarteProx  = cabVacasDescarte;

  const kgVacasDescProx    = vacasDescarteProx  * pVacaDescarte;
  const kgTernerosInvProx  = ternerosInvProx    * pesoTernProx;
  const kgNovillosFaenaProx= novillosFaenaProx  * pesoNovFaenaProx;
  const kgVaqDescProx      = vaquillonaDescProx * pesoVaqProx;
  const kgTotalProx        = kgVacasDescProx + kgTernerosInvProx + kgNovillosFaenaProx + kgVaqDescProx;
  const kgHaProx           = hectareas ? Math.round(kgTotalProx / hectareas) : 0;
  const tendencia          = kgHaProx !== kgHaAct ? (kgHaProx === Math.max(kgHaProx, kgHaAct) ? "sube" : "baja") : "estable";

  // Tabla mensual de acumulación de kg (actual: desde hoy hasta 30/jun)
  // ── Parición escalonada 3 meses ─────────────────────────────────────────────
  // Los terneros nacen repartidos en 3 meses (paricionMes, +1, +2)
  // Parición escalonada — calculado con función top-level calcLote
  const lotesPacion = [
    calcLote(0, paricionMes, paricionAnio, ternNacidosVivos, pesoNacimiento, gdpTernero, meseDestete, MESES_ES),
    calcLote(1, paricionMes, paricionAnio, ternNacidosVivos, pesoNacimiento, gdpTernero, meseDestete, MESES_ES),
    calcLote(2, paricionMes, paricionAnio, ternNacidosVivos, pesoNacimiento, gdpTernero, meseDestete, MESES_ES),
  ];

  // Kg totales de terneros
  let kgTernerosAlCierre  = 0;
  let kgTernerosAlDestete = 0;
  for (let li = 0; li !== lotesPacion.length; li++) {
    kgTernerosAlCierre  += lotesPacion[li].cabLote * lotesPacion[li].kgAlCierre;
    kgTernerosAlDestete += lotesPacion[li].cabLote * lotesPacion[li].kgAlDestete;
  }

  // Mes actual para resaltar en la tabla
  const mesActual = new Date().getMonth();
  const anioActual = new Date().getFullYear();

  const tablaAcumulacion = calcTablaAcum(mesesHastaCierre, paricionMes, pesoNacimiento, gdpTernero, gdpNovilloInv, gdpNovilloFaena, meseDestete, MESES_ES);
  const historialKgHa    = calcHistorialKgHa(historialAnos, pVacaDescarte, pTerneroInvernada, pNovilloInvernada, pNovilloFaena, hectareas, anoGanadero, kgHaAct, kgTotalAct, kgHaProx, kgTotalProx);

  const SECCIONES = [
    { id: "stock",        label: "Stock hacienda",    icon: "🐄" },
    { id: "movimientos",  label: "Movimientos",        icon: "🔄" },
    { id: "rendimiento",  label: "Rendimiento",        icon: "📊" },
    { id: "costos",       label: "Costos estructura",  icon: "💰" },
    { id: "config",       label: "Cotizaciones",       icon: "💲" },
    { id: "pastaje",      label: "Pastaje",            icon: "🤝" },
    { id: "historico",    label: "Histórico",          icon: "📈" },
    { id: "semaforo",     label: "Semáforo",           icon: "🚦" },
  ];

  // ── Mini helper: campo editable con +/- ─────────────────────────────────
  // EditField definido como componente de nivel superior (ver arriba)

  return (
    <div className="app-bg text-slate-800 font-sans antialiased min-h-screen">
      <nav className="sticky top-0 z-50" style={{ background: "#fff", borderBottom: "1px solid #E6EBE5", fontFamily: SANS }}>
        <div style={{ maxWidth: 1100, margin: "0 auto", padding: "13px clamp(16px,4vw,32px)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <button onClick={onVolver}
            style={{ display: "inline-flex", alignItems: "center", gap: 7, background: "#163D44", border: "none", cursor: "pointer", color: "#fff", fontWeight: 800, fontSize: 13, fontFamily: SANS, padding: "10px 15px", borderRadius: 12 }}>
            <ArrowLeft size={16} />
            <span className="hidden sm:inline">Volver</span>
          </button>
          <img src={`data:image/png;base64,${LOGO_B64}`} alt="SoyPekun"
            style={{ height: 34, width: "auto", objectFit: "contain", maxWidth: 150 }} />
          <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
            <button onClick={() => onSincronizar(datosSync)}
              style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#2F9D4E", border: "none", cursor: "pointer", color: "#fff", fontWeight: 800, fontSize: 12.5, fontFamily: SANS, padding: "9px 13px", borderRadius: 11 }}>
              <RefreshCw size={14} />
              <span className="hidden sm:inline">Sync</span>
            </button>
            <span className="hidden sm:inline" style={{ fontSize: 11, fontWeight: 800, color: "#163D44", background: "#EAF1F0", padding: "7px 12px", borderRadius: 999, letterSpacing: ".04em" }}>MI CAMPO</span>
          </div>
        </div>
        {/* Año ganadero bar */}
        <div className="border-t border-slate-100 px-3 sm:px-6 lg:px-8 py-2 flex items-center gap-3 overflow-x-auto">
          <span className="text-xs text-slate-400 font-semibold shrink-0">Año ganadero:</span>
          <div className="flex items-center gap-2">
            <span className={`text-xs font-black px-3 py-1 rounded-full ${!anoViendo ? "text-white" : "bg-slate-100 text-slate-500 cursor-pointer hover:bg-slate-200"}`}
              style={!anoViendo ? { background: "#163D44" } : undefined}
              onClick={() => setAnoViendo(null)}>
              {anoGanadero} {!anoViendo && "· actual"}
            </span>
            {Object.keys(historialAnos).sort().reverse().map(ano => (
              <span key={ano}
                className={`text-xs font-bold px-3 py-1 rounded-full cursor-pointer transition-all ${anoViendo === ano ? "bg-slate-700 text-white" : "bg-slate-100 text-slate-500 hover:bg-slate-200"}`}
                onClick={() => setAnoViendo(ano)}>
                {ano}
              </span>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-2 shrink-0">
            {anoViendo && (
              <span className="text-xs font-bold text-amber-600 bg-amber-50 border border-amber-200 px-3 py-1 rounded-full">
                Solo lectura — año {anoViendo}
              </span>
            )}
            {Object.keys(historialAnos).length > 0 && (!anoViendo || anoViendo === Object.keys(historialAnos).sort().pop()) && (
              <button onClick={() => {
                const ultimo = Object.keys(historialAnos).sort().pop();
                if (window.confirm(`¿Reabrir el año ${ultimo}?\n\nSe restauran sus datos tal como estaban justo antes de cerrarlo y volvés a ese año para poder editarlo (agregar o sacar animales) y después cerrarlo de nuevo.\n\nOjo: si ya cargaste algo en el año actual, se reemplaza por los datos del año reabierto.`)) {
                  onReabrirAno && onReabrirAno();
                  setAnoViendo(null);
                }
              }}
                className="text-xs font-bold px-3 py-1 rounded-full transition-all"
                style={{ color: "#163D44", border: "1px dashed #9DBAB0", background: "#EAF1F0" }}>
                ↩ Reabrir {anoViendo ? "este año" : "último año"}
              </button>
            )}
            {!anoViendo && (
              <button onClick={() => {
                if (window.confirm(`¿Cerrar el año ${anoGanadero} y abrir el siguiente? El stock se mantiene.`)) onCerrarAno({
                  nota: window.prompt("📝 Notas del ejercicio " + anoGanadero + " (opcional): clima, ventas, decisiones que quieras recordar...", "") || "",
                  totalStock: totalStockCampo, kgTotalAnio: kgTotalAct, kgHaAnio: kgHaAct, evTotal: evTotal,
                  ingresoAnio: Math.round((ingresoCria||0)+(ingresoRecria||0)+(ingresoTerm||0)+(ingresoPastaje||0)+(hiltonIngresoPesos||0)+(ue481IngresoPesos||0)+(ingresoVentas||0)),
                });
              }}
                className="text-xs font-bold text-slate-400 hover:text-orange-500 border border-dashed border-slate-200 hover:border-orange-300 px-3 py-1 rounded-full transition-all">
                Cerrar año →
              </button>
            )}
          </div>
        </div>
      </nav>

      {/* ── Línea de tiempo año ganadero ──────────────────────────────────── */}
      {(() => {
        const hoy = new Date();
        const cierre = new Date(hoy.getFullYear(), 5, 30);
        if (hoy > cierre) cierre.setFullYear(cierre.getFullYear() + 1);
        const inicio = new Date(cierre.getFullYear() - 1, 6, 1);
        const total  = Math.round((cierre - inicio) / 86400000);
        const trans  = Math.round((hoy - inicio) / 86400000);
        const restantes = Math.round((cierre - hoy) / 86400000);
        const pct = Math.min(100, Math.max(0, (trans / total) * 100));
        const color = restantes < 30 ? "linear-gradient(90deg,#ef4444,#f97316)"
                    : restantes < 90 ? "linear-gradient(90deg,#f59e0b,#eab308)"
                    : "linear-gradient(90deg,#10b981,#059669)";
        return (
          <div className="px-3 sm:px-6 lg:px-8 py-2 bg-white border-b border-slate-100">
            <div className="max-w-[1100px] mx-auto flex items-center gap-3">
              <span className="text-xs text-slate-400 shrink-0">1 jul {inicio.getFullYear()}</span>
              <div className="flex-1 relative h-3 bg-slate-100 rounded-full overflow-hidden border border-slate-200">
                <div className="h-full rounded-full" style={{ width: pct + "%", background: color }} />
              </div>
              <span className={`text-xs font-black shrink-0 ${restantes < 30 ? "text-red-500" : restantes < 90 ? "text-amber-500" : "text-emerald-600"}`}>
                {restantes}d → 30/06/{cierre.getFullYear()}
              </span>
            </div>
          </div>
        );
      })()}

      <div className="w-full max-w-[1200px] mx-auto px-2 sm:px-4 py-4 md:py-6">

        {/* KPI resumen */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-5 simulator-enter">
          {[
            { label:"Total hacienda", value:`${totalStockCampo} cab`, color:"text-slate-800", icon:"🐄" },
            { label:"Cría",           value:`${cabCria} cab`, color:"text-emerald-700", icon:"🐮" },
            { label:"Recría",         value:`${cabRec} cab`, color:"text-blue-700", icon:"🐂" },
            { label:"Terminación",    value:`${cabTerm} cab`, color:"text-amber-700", icon:"🥩" },
          ].map((k,i) => (
            <div key={i} className="kpi-pop bg-white rounded-2xl border-2 border-slate-100 p-4 flex flex-col gap-1 shadow-sm card-hover">
              <span className="text-xl">{k.icon}</span>
              <span className="text-xs sm:text-xs font-bold uppercase tracking-wider text-slate-400">{k.label}</span>
              <span className={`font-mono font-black text-2xl sm:text-xl ${k.color}`}>{k.value}</span>
            </div>
          ))}
        </div>

        {/* ── ¿Dónde está tu hacienda? (verificación anti-duplicados) ── */}
        {(cabCria + cabRec + cabTerm) > 0 && (
          <div className="mt-3 rounded-2xl p-4" style={{ background: "#fff", border: "1px solid #E6EBE5" }}>
            <p className="text-xs font-black uppercase tracking-widest mb-3" style={{ color: "#5A6B6E" }}>¿Dónde está tu hacienda?</p>
            <div className="flex items-center flex-wrap gap-2 text-sm font-black" style={{ color: "#163049" }}>
              <span style={{ background: "#EAF1F0", padding: "6px 12px", borderRadius: 999 }}>🐄 Cría {cabCria}</span>
              <span style={{ color: "#9DBAB0" }}>+</span>
              <span style={{ background: "#EAF1F0", padding: "6px 12px", borderRadius: 999 }}>🐂 Recría {cabRec}</span>
              <span style={{ color: "#9DBAB0" }}>+</span>
              <span style={{ background: "#EAF1F0", padding: "6px 12px", borderRadius: 999 }}>🥩 Terminación {cabTerm}</span>
              <span style={{ color: "#9DBAB0" }}>=</span>
              <span style={{ background: "#163D44", color: "#fff", padding: "6px 14px", borderRadius: 999 }}>{cabCria + cabRec + cabTerm} cab</span>
            </div>
            {cabPastaje > 0 && (
              <div className="flex items-center flex-wrap gap-2 text-sm font-black mt-2 pt-2 border-t" style={{ color: "#163049", borderColor: "#EEF2EE" }}>
                <span style={{ background: "#EAF1F0", padding: "6px 12px", borderRadius: 999 }}>Tuyos {cabCria + cabRec + cabTerm}</span>
                <span style={{ color: "#9DBAB0" }}>+</span>
                <span style={{ background: "#FFF1E6", color: "#B45309", padding: "6px 12px", borderRadius: 999 }}>🤝 Pastaje (terceros) {cabPastaje}</span>
                <span style={{ color: "#9DBAB0" }}>=</span>
                <span style={{ background: "#2F9D4E", color: "#fff", padding: "6px 14px", borderRadius: 999 }}>{cabCria + cabRec + cabTerm + cabPastaje} cab en el campo</span>
              </div>
            )}
            <p className="text-[11px] mt-2 leading-relaxed" style={{ color: "#5A6B6E" }}>Cada animal se cuenta una sola vez. Al destetar, los terneros pasan de Cría a Recría: <b>Cría baja y Recría sube</b>, el total no cambia. Si ves que Cría no baja al destetar, avisame el número de Cría antes y después.</p>
          </div>
        )}
        {hectareas > 0 && (() => {
          const cargaIdeal = 1.0;
          const pct     = Math.min(100, (evPorHa  / cargaIdeal) * 100);
          const pctProp = Math.min(100, (evPropHa / cargaIdeal) * 100);
          const pctPast = Math.min(100, (evPastHa / cargaIdeal) * 100);
          const estado = evPorHa < 0.7 ? { label: "Subutilizado", color: "bg-sky-100 text-sky-700 border-sky-300",         bar: "#0ea5e9" }
                       : evPorHa < 1.1 ? { label: "Óptimo",        color: "bg-emerald-100 text-emerald-700 border-emerald-300", bar: "#10b981" }
                       : evPorHa < 1.4 ? { label: "Cargado",       color: "bg-amber-100 text-amber-700 border-amber-300",   bar: "#f59e0b" }
                                       : { label: "Sobrecarga",    color: "bg-red-100 text-red-700 border-red-300",         bar: "#ef4444" };
          return (
            <div className="bg-white rounded-2xl border-2 border-slate-200 p-4 mb-5 shadow-sm">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <span className="text-lg">🌾</span>
                  <p className="text-xs font-black uppercase tracking-widest text-slate-600">Carga animal — EV/ha</p>
                </div>
                <span className={`text-xs font-black px-2.5 py-1 rounded-full border ${estado.color}`}>{estado.label}</span>
              </div>
              <div className="grid grid-cols-3 gap-3 mb-3">
                <div className="text-center">
                  <p className="text-xs text-slate-400">EV propio</p>
                  <p className="font-mono font-black text-xl text-slate-700">{Math.round(totalEV)}</p>
                  <p className="text-[11px] font-bold text-slate-500">{totalStockCampo} cab</p>
                </div>
                <div className="text-center">
                  <p className="text-xs text-slate-400">EV pastaje</p>
                  <p className="font-mono font-black text-xl text-orange-500">{Math.round(evPastaje)}</p>
                  <p className="text-[11px] font-bold text-orange-500">{cabPastaje} cab</p>
                </div>
                <div className="text-center">
                  <p className="text-xs text-slate-400">EV/ha total</p>
                  <p className="font-mono font-black text-2xl" style={{ color: estado.bar }}>{evPorHa.toFixed(2)}</p>
                  <p className="text-[11px] font-bold" style={{ color: estado.bar }}>{totalStockCampo + cabPastaje} cab en el campo</p>
                </div>
              </div>
              {/* Barra apilada: propio (azul) + pastaje (naranja) */}
              <div className="h-3 bg-slate-100 rounded-full overflow-hidden border border-slate-200 flex">
                <div className="h-full transition-all" style={{ width: pctProp + "%", background: estado.bar }} />
                {evPastaje > 0 && <div className="h-full transition-all" style={{ width: pctPast + "%", background: "#f97316" }} />}
              </div>
              {evPastaje > 0 && (
                <div className="flex items-center gap-4 mt-2 text-xs text-slate-500">
                  <span className="flex items-center gap-1"><span style={{ display:"inline-block", width:10, height:10, borderRadius:"50%", background: estado.bar }} /> Propio {evPropHa.toFixed(2)} EV/ha</span>
                  <span className="flex items-center gap-1"><span style={{ display:"inline-block", width:10, height:10, borderRadius:"50%", background:"#f97316" }} /> Pastaje {evPastHa.toFixed(2)} EV/ha</span>
                </div>
              )}
              <p className="text-xs text-slate-400 text-center mt-1.5">Referencia: 1.0 EV/ha · zona templada típica · ajustá según receptividad real</p>
            </div>
          );
        })()}


        {/* ── Balance del año cerrado (solo cuando vemos historial) ────── */}
        {anoViendo && stockActivo?.balance && (() => {
          const b = stockActivo.balance;
          const pos = b.rendimientoReal >= 0;
          return (
            <div className="bg-white rounded-2xl border-2 border-violet-200 p-4 mb-5 shadow-sm">
              <p className="text-xs font-black uppercase tracking-widest text-violet-700 mb-3">📋 Balance del año {anoViendo}</p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-3">
                {[
                  { label: "kg nov producidos", value: (b.kgTotalAnio||0).toLocaleString("es-AR") + " kg", color: "text-emerald-700" },
                  { label: "kg/ha", value: (b.kgHaAnio||0) + " kg/ha", color: "text-sky-700" },
                  { label: "% destete", value: (b.pctDestete||0) + "%", color: "text-amber-700" },
                  { label: "EV/ha", value: (b.evPorHa||0).toFixed(2), color: "text-teal-700" },
                ].map((k,i) => (
                  <div key={i} className="bg-slate-50 rounded-xl border border-slate-200 p-2.5 text-center">
                    <p className="text-xs text-slate-400">{k.label}</p>
                    <p className={`font-black text-base ${k.color}`}>{k.value}</p>
                  </div>
                ))}
              </div>
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="bg-emerald-50 rounded-xl p-2.5">
                  <p className="text-xs text-slate-400">Ingreso</p>
                  <p className="font-black text-emerald-700">{fmtMoney(b.ingresoAnio||0)}</p>
                </div>
                <div className="bg-red-50 rounded-xl p-2.5">
                  <p className="text-xs text-slate-400">Costo estructura</p>
                  <p className="font-black text-red-700">−{fmtMoney(b.costoEst||0)}</p>
                </div>
                <div className={`rounded-xl p-2.5 ${pos?"bg-emerald-100":"bg-red-100"}`}>
                  <p className="text-xs text-slate-400">Margen neto real</p>
                  <p className={`font-black text-base ${pos?"text-emerald-800":"text-red-800"}`}>{fmtMoney(b.rendimientoReal||0)}</p>
                </div>
              </div>
            </div>
          );
        })()}
        <style>{`
          .campo-sidebar { display:flex; flex-direction:column; gap:4px; width:176px; flex-shrink:0; position:sticky; top:5.5rem; }
          .campo-mobile-nav { display:none; }
          @media (max-width: 767px) {
            .campo-sidebar { display:none; }
            .campo-mobile-nav { display:grid; grid-template-columns:repeat(3,1fr); gap:8px; margin-bottom:20px; }
          }
        `}</style>
        <div style={{display:"flex", gap:"1.5rem", alignItems:"flex-start"}}>

          {/* Sidebar desktop — no se renderiza en resultado */}
          <div className="campo-sidebar">
            {SECCIONES.map(s => (
              <button key={s.id} onClick={() => handleSetSeccion(s.id)}
                style={{width:"100%", display:"flex", alignItems:"center", gap:"10px", padding:"11px 14px", borderRadius:"13px", textAlign:"left", transition:"all 0.15s", fontFamily:SANS, border: seccion===s.id?"none":"1px solid #E6EBE5", background: seccion===s.id?"#163D44":"#fff", color: seccion===s.id?"#fff":"#5A6B6E", boxShadow: seccion===s.id?"0 6px 16px rgba(22,61,68,.28)":"none"}}>
                <span style={{fontSize:"16px", lineHeight:1}}>{s.icon}</span>
                <span style={{fontSize:"10px", fontWeight:900, textTransform:"uppercase", letterSpacing:"0.08em", lineHeight:1.2}}>{s.label}</span>
              </button>
            ))}
          </div>

          {/* Main content */}
          <div style={{flex:1, minWidth:0}}>

            {/* Grilla mobile */}
            <div className="campo-mobile-nav">
              {SECCIONES.map(s => (
                <button key={s.id} onClick={() => handleSetSeccion(s.id)}
                  style={{display:"flex", flexDirection:"column", alignItems:"center", gap:"4px", padding:"10px 4px", borderRadius:"14px", fontFamily:SANS, border: seccion===s.id?"none":"1px solid #E6EBE5", background: seccion===s.id?"#163D44":"#fff", color: seccion===s.id?"#fff":"#5A6B6E", transition:"all 0.15s", boxShadow: seccion===s.id?"0 6px 16px rgba(22,61,68,.28)":"none"}}>
                  <span style={{fontSize:"20px", lineHeight:1}}>{s.icon}</span>
                  <span style={{fontSize:"9px", fontWeight:900, textTransform:"uppercase", letterSpacing:"0.07em", lineHeight:1.2, textAlign:"center"}}>{s.label}</span>
                </button>
              ))}
            </div>

          {/* ══════════════════════════════════════════════════════════════
              STOCK HACIENDA
          ══════════════════════════════════════════════════════════════ */}
          {seccion === "stock" && !subStock && (
            <div className="space-y-4 sim-zoom-enter">
  
              {/* ── CRÍA — vista fija ───────────────────────────────────────── */}
              <div className="cat-enter bg-white rounded-3xl overflow-hidden" style={{ animationDelay:"0.05s", border:"1px solid #E6EBE5", boxShadow:"0 1px 2px rgba(22,48,73,.04)" }}>
                <div className="h-1.5 bg-gradient-to-r from-emerald-400 to-teal-400"/>
                <div className="p-5">
                  <div className="flex items-center justify-between mb-4">
                    <div className="flex items-center gap-3">
                      <span className="text-2xl">🐮</span>
                      <div>
                        <p className="text-xs font-black uppercase tracking-widest text-emerald-700">Cría</p>
                        <p className="text-3xl font-black" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif", color:"#163049" }}>{cabCria} <span className="text-base font-bold text-slate-400">cab</span></p>
                      </div>
                    </div>
                    <button onClick={entrarCria}
                      className="flex items-center gap-1.5 text-xs font-black text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 px-3 py-2 rounded-xl transition-all">
                      ✏️ Editar
                    </button>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {[
                      { label:"Vacas",           val: criaDatos.vacas,                 color:"text-emerald-800" },
                      { label:"Vaquillonas",     val: (criaDatos.vaquillonas1??criaDatos.vaquillonas??0), color:"text-emerald-700" },
                      { label:"Toros",           val: criaDatos.toros,                 color:"text-slate-700"   },
                      { label:"Vacías (desc.)",  val: criaDatos.vacias||0,             color:"text-rose-600"    },
                      { label:"Tern. no dest.",  val: totalTernerosAlPie,  color:"text-blue-700"    },
                      { label:"% Preñez",        val: `${criaDatos.pctPreniez??85}%`,  color:"text-emerald-700" },
                      { label:"% Destete",       val: `${criaDatos.pctDestete??75}%`,  color:"text-emerald-700" },
                      { label:"% Mort. cría",    val: `${criaDatos.pctMortandadCria??2}%`, color:"text-slate-500" },
                    ].map(({label,val,color})=>(
                      <div key={label} className="bg-emerald-50 border border-emerald-100 rounded-xl px-3 py-2">
                        <p className="text-xs text-slate-400">{label}</p>
                        <p className={`font-black text-base ${color}`}>{val}</p>
                      </div>
                    ))}
                  </div>
                  {(() => {
                    const MESES_C = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
                    const pMes = criaDatos.paricionMes ?? 9;
                    const pAnio = criaDatos.paricionAnio ?? new Date().getFullYear();
                    const mDest = criaDatos.mesesDestete ?? 6;
                    const destMes = (pMes + mDest) % 12;
                    const destAnio = (pMes + mDest) >= 12 ? pAnio + 1 : pAnio;
                    const diasParaDest = Math.round((new Date(destAnio, destMes, 1) - new Date()) / 86400000);
                    return (
                      <div className="mt-3 flex items-center gap-2 flex-wrap">
                        <span className="text-xs text-slate-400">Parición: <b className="text-slate-600">{MESES_C[pMes]} {pAnio}</b></span>
                        <span className="text-xs text-slate-300">·</span>
                        <div className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-black ${diasParaDest < 0 ? "bg-emerald-100 text-emerald-700" : diasParaDest < 30 ? "bg-orange-100 text-orange-700" : "bg-blue-100 text-blue-700"}`}>
                          {diasParaDest < 0 ? "✅ Destete alcanzado" : `🗓 Destete: ${MESES_C[destMes]} ${destAnio} (${diasParaDest}d)`}
                        </div>
                        <span className="text-xs text-slate-400">Repos: <b className="text-slate-600">{criaDatos.pctReposicion??30}%</b></span>
                        <span className="text-xs text-slate-400">M/H: <b className="text-slate-600">{criaDatos.pctMachos??50}/{100-(criaDatos.pctMachos??50)}</b></span>
                      </div>
                    );
                  })()}
                </div>
              </div>
  
              {/* ── RECRÍA — vista fija ─────────────────────────────────────── */}
              <div className="cat-enter bg-white rounded-3xl overflow-hidden" style={{ animationDelay:"0.12s", border:"1px solid #E6EBE5", boxShadow:"0 1px 2px rgba(22,48,73,.04)" }}>
                <div className="h-1.5 bg-gradient-to-r from-blue-400 to-indigo-400"/>
                <div className="p-5">
                  <div className="flex items-center justify-between mb-4">
                    <div className="flex items-center gap-3">
                      <span className="text-2xl">🐂</span>
                      <div>
                        <p className="text-xs font-black uppercase tracking-widest text-blue-700">Recría</p>
                        <p className="text-3xl font-black" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif", color:"#163049" }}>{cabRec} <span className="text-base font-bold text-slate-400">cab</span></p>
                      </div>
                    </div>
                    <button onClick={entrarRecria}
                      className="flex items-center gap-1.5 text-xs font-black text-blue-700 bg-blue-50 border border-blue-200 hover:bg-blue-100 px-3 py-2 rounded-xl transition-all">
                      ✏️ Editar
                    </button>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {[
                      { label:"Marca líq. machos",   val: reciaDatos.ternerosLiquidaMachos,  color:"text-blue-800"   },
                      { label:"Marca líq. hembras",  val: reciaDatos.ternerosLiquidaHembras, color:"text-rose-600"   },
                      { label:"Compra machos",        val: reciaDatos.ternerosCompraMachos,   color:"text-indigo-700" },
                      { label:"Compra hembras",       val: reciaDatos.ternerosCompraHembras,  color:"text-pink-600"   },
                      { label:"Novillos (para vender)", val: reciaDatos.novillos,             color:"text-amber-700"  },
                      { label:"% Mort. recría",       val: `${reciaDatos.pctMortandadRecria??2}%`, color:"text-slate-500" },
                    ].map(({label,val,color})=>(
                      <div key={label} className="bg-blue-50 border border-blue-100 rounded-xl px-3 py-2">
                        <p className="text-xs text-slate-400">{label}</p>
                        <p className={`font-black text-base ${color}`}>{val}</p>
                      </div>
                    ))}
                  </div>
                  {(reciaDatos.ternerosLiquidaMachos+reciaDatos.ternerosLiquidaHembras) > 0 && (
                    <div className="mt-3 flex items-center gap-2 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
                      <span className="text-sm">✓</span>
                      <p className="text-xs text-emerald-700 font-semibold">{reciaDatos.ternerosLiquidaMachos+reciaDatos.ternerosLiquidaHembras} terneros destetados en recría — {reciaDatos.ternerosLiquidaMachos}M + {reciaDatos.ternerosLiquidaHembras}H</p>
                    </div>
                  )}
                </div>
              </div>
  
              {/* ── TERMINACIÓN — vista fija ────────────────────────────────── */}
              <div className="cat-enter bg-white rounded-3xl overflow-hidden" style={{ animationDelay:"0.19s", border:"1px solid #E6EBE5", boxShadow:"0 1px 2px rgba(22,48,73,.04)" }}>
                <div className="h-1.5 bg-gradient-to-r from-amber-400 to-orange-400"/>
                <div className="p-5">
                  <div className="flex items-center justify-between mb-4">
                    <div className="flex items-center gap-3">
                      <span className="text-2xl">🥩</span>
                      <div>
                        <p className="text-xs font-black uppercase tracking-widest text-amber-700">Terminación</p>
                        <p className="text-3xl font-black" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif", color:"#163049" }}>{cabTerm} <span className="text-base font-bold text-slate-400">cab</span></p>
                      </div>
                    </div>
                    <button onClick={entrarTerminacion}
                      className="flex items-center gap-1.5 text-xs font-black text-amber-700 bg-amber-50 border border-amber-200 hover:bg-amber-100 px-3 py-2 rounded-xl transition-all">
                      ✏️ Editar
                    </button>
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    {[
                      { label:"Campo",          val: terminacionDatos.novillosCampo,              color:"text-amber-800"  },
                      { label:"Feedlot",        val: terminacionDatos.novillosFeedlot,            color:"text-orange-700" },
                      { label:"Peso prom.",     val: `${terminacionDatos.pesoPromedioKg} kg`,     color:"text-slate-700"  },
                      { label:"% Mort. feedlot",val: `${terminacionDatos.pctMortandadFeedlot??2}%`, color:"text-slate-500" },
                    ].map(({label,val,color})=>(
                      <div key={label} className="bg-amber-50 border border-amber-100 rounded-xl px-3 py-2">
                        <p className="text-xs text-slate-400">{label}</p>
                        <p className={`font-black text-base ${color}`}>{val}</p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
  
            </div>
          )}
  
          {/* ── DETALLE CRÍA ─────────────────────────────────────────────── */}
          {seccion === "stock" && subStock === "cria" && (
            <div className="sim-zoom-enter space-y-4">
              <button onClick={() => { setSnapCria(null); setSubStock(null); }} className="flex items-center gap-2 text-slate-500 hover:text-slate-800 text-xs font-bold uppercase tracking-widest transition-colors">
                <ArrowLeft size={14} /> Volver a stock
              </button>
              <SaveUndoBar
                modificado={snapCria !== null}
                onGuardar={async () => { await guardarEstado(vacaStore.getState().__userEmail); setSnapCria(null); }}
                onDeshacer={deshacerCria}
              />
              {/* Pestañas internas de Cría */}
              <div className="flex gap-2">
                <button onClick={() => setCriaTab("rodeo")}
                  className={`flex-1 px-3 py-2.5 rounded-2xl text-sm font-black transition-all ${criaTab === "rodeo" ? "bg-emerald-600 text-white shadow" : "bg-white text-slate-500 border-2 border-slate-200"}`}>
                  🐄 Rodeo
                </button>
                <button onClick={() => setCriaTab("diagnostico")}
                  className={`flex-1 px-3 py-2.5 rounded-2xl text-sm font-black transition-all ${criaTab === "diagnostico" ? "bg-sky-600 text-white shadow" : "bg-white text-slate-500 border-2 border-slate-200"}`}>
                  🔬 Tacto / Eco
                </button>
              </div>

              {criaTab === "diagnostico" && (
                <DiagnosticoPreniez criaDatos={criaDatos} setCriaActiva={setCriaActiva} anoViendo={anoViendo} onToast={onToast} />
              )}

              {criaTab === "rodeo" && (
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-emerald-400 to-teal-400" />
                <div className="p-5 md:p-6 space-y-6">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-black uppercase tracking-widest text-emerald-700">Cría — stock</p>
                    {!anoViendo && (
                      <button
                        onClick={() => {
                          if (!window.confirm("¿Poner TODA la cría en 0? (vacas, vaquillonas, toros, terneros, diagnósticos). Podés deshacerlo con \"Deshacer\" antes de salir.")) return;
                          setCriaActiva(p => ({
                            ...p,
                            vacas: 0, vaquillonas1: 0, vaquillonas2: 0, vaquillonas: 0,
                            toros: 0, vacias: 0, vacaCut: 0, vaqRechazo: 0,
                            ternerosNoDestetados: 0,
                            ciclos: (p.ciclos ?? []).map(c => ({
                              ...c,
                              ternerosAlPie: 0, ternerosDestetados: 0,
                              machosDestetados: 0, hembrasDestetadas: 0,
                              estado: "al_pie", pctPreniez: 0, pctDestete: 0,
                              transferidoRecria: false, fechaDesteReal: null,
                            })),
                            diagnosticos: [],
                            pctPreniez: 0, pctDestete: 0,
                          }));
                          onToast && onToast("🔄 Cría puesta en 0 — verificá que se guarde", "success");
                        }}
                        className="shrink-0 text-xs font-black px-3 py-1.5 rounded-xl border-2 border-rose-300 text-rose-600 hover:bg-rose-50 transition-all active:scale-95">
                        🔄 Poner todo en 0
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <EditField label="Vacas" value={criaDatos.vacas} onChange={v=>setCriaActiva(p=>({...p,vacas:v}))} hint="Vacas con cría o sin servicio" />
                    <EditField label="Vaquillonas 1° Servicio" value={criaDatos.vaquillonas1??criaDatos.vaquillonas??0} onChange={v=>setCriaActiva(p=>({...p,vaquillonas1:v}))} hint="Entrada al rodeo por primera vez" />
                    <EditField label="Vaquillonas 2° Servicio" value={criaDatos.vaquillonas2??0} onChange={v=>setCriaActiva(p=>({...p,vaquillonas2:v}))} hint="Segundo servicio — ya acreditadas" />
                    <EditField label="Toros" value={criaDatos.toros} onChange={v=>setCriaActiva(p=>({...p,toros:v}))} hint={`Relación ${criaDatos.toros>0?Math.round((criaDatos.vacas+(criaDatos.vaquillonas1??criaDatos.vaquillonas??0)+(criaDatos.vaquillonas2??0))/criaDatos.toros):0}:1 vaca/toro`} />
                    <EditField label="Vacas vacías (descarte)" value={criaDatos.vacias||0} onChange={v=>setCriaActiva(p=>({...p,vacias:v}))} hint="Van al rendimiento como descarte" />
                    <EditField label="Peso vaca descarte (kg)" value={criaDatos.pesoVacaDescarte??380} onChange={v=>setCriaActiva(p=>({...p,pesoVacaDescarte:Math.max(200,Math.min(600,v))}))} step={10} suffix="kg" hint="Peso promedio vaca al momento de faena" />
                  </div>

                  {/* Descartes — Vaca CUT y Vaq Rechazo */}
                  <div>
                    <p className="text-xs font-black uppercase tracking-widest text-slate-600 mb-3">Descartes</p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <EditField label="Vaca CUT" value={criaDatos.vacaCut??0} onChange={v=>setCriaActiva(p=>({...p,vacaCut:v}))} hint="Vacas descartadas por producción o dentición" />
                      <EditField label="Vaq Rechazo" value={criaDatos.vaqRechazo??0} onChange={v=>setCriaActiva(p=>({...p,vaqRechazo:v}))} hint="Vaquillonas que no quedaron preñadas" />
                    </div>
                    {/* Sincronizar a Terminación */}
                    {((criaDatos.vacaCut??0) > 0 || (criaDatos.vaqRechazo??0) > 0) && (
                      <div className="mt-3">
                        <SyncDescartesBtn
                          criaDatos={criaDatos}
                          setCriaActiva={setCriaActiva}
                          setTermActiva={setTermActiva}
                          onToast={onToast}
                        />
                      </div>
                    )}
                  </div>

                  {/* Terneros no destetados + destete parcial */}
                  <div>
                    <p className="text-xs font-black uppercase tracking-widest text-emerald-700 mb-3">Terneros al pie</p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3 flex items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-slate-600">🐂 Terneros para destetar</p>
                          <p className="text-2xl font-black text-amber-800">{totalTernerosAlPie}</p>
                          <p className="text-[11px] text-slate-400">se carga por ciclo (abajo)</p>
                        </div>
                      </div>
                      <div className="bg-slate-50 border border-slate-200 rounded-2xl p-3 flex items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-slate-600">Destetados este año</p>
                          <p className="text-2xl font-black text-emerald-700">{totalTernerosDestetados}</p>
                        </div>
                      </div>
                    </div>
                  </div>
  
                  {/* Preñez, destete y mortandad */}
                  <div>
                    <p className="text-xs font-black uppercase tracking-widest text-emerald-700 mb-3">% Productivos — sincronizados con Rendimiento</p>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-xs text-slate-500 font-semibold">% Preñez</span>
                          <span className="text-[10px] text-sky-700 font-black bg-sky-100 px-1.5 py-0.5 rounded-full">del tacto</span>
                        </div>
                        <div className="bg-emerald-50 border-2 border-emerald-200 rounded-xl px-3 py-2.5">
                          {pctPreniezAgg != null
                            ? <span className="text-2xl font-black text-emerald-700">{pctPreniezAgg}%</span>
                            : <span className="text-base font-black text-slate-400">Sin datos</span>}
                        </div>
                        <p className="text-[11px] text-slate-400">{pctPreniezAgg != null ? `${_totPrenTactos} preñadas ÷ ${_totRevTactos} revisadas` : "cargá un tacto / eco"}</p>
                        {pctPreniezAgg != null && _tactoParicionLabel && (
                          <p className="text-[11px] font-bold" style={{ color: "#0369a1" }}>→ parición {_tactoParicionLabel} (futura){_tactoDesteteLabel ? ` · su destete se sabrá ~${_tactoDesteteLabel}` : ""}</p>
                        )}
                      </div>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="text-xs text-slate-500 font-semibold">% Destete</span>
                          <span className="text-[10px] text-emerald-700 font-black bg-emerald-100 px-1.5 py-0.5 rounded-full">auto</span>
                        </div>
                        <div className="bg-emerald-50 border-2 border-emerald-200 rounded-xl px-3 py-2.5">
                          <span className="text-2xl font-black text-emerald-700">{pctDesteteAgg}%</span>
                        </div>
                        <p className="text-[11px] text-slate-400">{totalDestetadosReal} destetados ÷ {nacidosTotales} nacidos</p>
                        <p className="text-[11px] font-bold" style={{ color: "#047857" }}>→ parición pasada (ya destetada)</p>
                      </div>
                      <EditField label="Peso al destete (kg)" value={criaDatos.pesoDesteteKg??187} onChange={v=>setCriaActiva(p=>({...p,pesoDesteteKg:Math.max(100,Math.min(300,v))}))} step={5} suffix="kg" hint="175-200 kg típico para Argentina. Impacta en margen de Cría y costo de reposición de Recría." />
                      <EditField label="% Mortandad cría" value={criaDatos.pctMortandadCria??2} onChange={v=>setCriaActiva(p=>({...p,pctMortandadCria:Math.min(10,Math.max(0,v))}))} step={0.5} suffix="%" hint="0% a 10%" />
                    </div>
                    {pctPreniezAgg != null && (
                      <div className="mt-3 p-3 rounded-2xl text-[11px] leading-relaxed" style={{ background: "#F1F5F9", border: "1px solid #E2E8F0", color: "#475569" }}>
                        <span className="font-black" style={{ color: "#163049" }}>Ojo con los tiempos:</span> el <b>% preñez</b> es de la <b>parición que viene</b>{_tactoParicionLabel ? ` (${_tactoParicionLabel})` : ""} — el destete de esos terneros recién se conocerá {_tactoDesteteLabel ? <>~<b>{_tactoDesteteLabel}</b></> : "más adelante"}. El <b>% destete</b> de acá es de la <b>parición pasada</b> (los que ya destetaste). Son ciclos distintos; para proyectar, el destete pasado se usa como estimación del que viene.
                      </div>
                    )}
                    {/* GDP Ternero */}
                    <div className="mt-3 p-3 bg-emerald-50 border border-emerald-200 rounded-2xl">
                      <p className="text-xs font-black text-emerald-700 mb-2">⚡ GDP Ternero — nacimiento → destete</p>
                      <div className="flex items-center gap-3">
                        <button onClick={()=>setGdpTernero(v=>Math.max(0,Math.round((v-0.1)*10)/10))}
                          className="w-8 h-8 rounded-lg bg-emerald-700 text-white font-black flex items-center justify-center text-sm active:scale-95">−</button>
                        <input type="range" min="0" max="1.5" step="0.1" value={gdpTernero}
                          onChange={e=>setGdpTernero(Math.round(parseFloat(e.target.value)*10)/10)}
                          className="flex-1 accent-emerald-500"/>
                        <button onClick={()=>setGdpTernero(v=>Math.min(1.5,Math.round((v+0.1)*10)/10))}
                          className="w-8 h-8 rounded-lg bg-emerald-700 text-white font-black flex items-center justify-center text-sm active:scale-95">+</button>
                        <span className="font-mono font-black text-emerald-800 text-lg w-16 text-right">{gdpTernero.toFixed(1)} kg/d</span>
                        <span className="text-xs text-emerald-600 font-semibold whitespace-nowrap">→ destete: <b>{pesoDestete} kg</b></span>
                      </div>
                    </div>
                  </div>
  
                  {/* Ciclos de parición */}
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-black uppercase tracking-widest text-emerald-700">Ciclos de parición</p>
                      <button onClick={() => setCriaActiva(p => {
                        const dPar = new Date(); dPar.setMonth(dPar.getMonth() - 7);
                        return {
                        ...p,
                        ciclos: [...(p.ciclos ?? []), {
                          id: "ciclo_" + Date.now(),
                          servicio: "primavera",
                          paricionMes: dPar.getMonth(),
                          paricionAnio: dPar.getFullYear(),
                          mesesDestete: 7,
                          pctPreniez: 85,
                          pctDestete: 75,
                          pesoDesteteKg: 187,
                          ternerosAlPie: 0,
                          pctMachos: 50,
                          estado: "al_pie",
                          ternerosDestetados: 0,
                          fechaDesteReal: null,
                        }]
                        };
                      })}
                        className="text-xs font-black px-3 py-1.5 bg-emerald-100 hover:bg-emerald-200 text-emerald-700 rounded-xl transition-all active:scale-95">
                        + Agregar ciclo
                      </button>
                    </div>
                    {ciclos.map((ciclo, idx) => {
                      const MESES = ["Enero","Febrero","Marzo","Abril","Mayo","Junio","Julio","Agosto","Septiembre","Octubre","Noviembre","Diciembre"];
                      const MESES_C = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
                      const mesDest = (ciclo.paricionMes + ciclo.mesesDestete) % 12;
                      const anioDest = (ciclo.paricionMes + ciclo.mesesDestete) >= 12 ? ciclo.paricionAnio + 1 : ciclo.paricionAnio;
                      const diasParaDest = Math.round((new Date(anioDest, mesDest, 1) - new Date()) / 86400000);
                      const madresCiclo = criaDatos.vacas + (criaDatos.vaquillonas1??0) + (criaDatos.vaquillonas2??0);
                      // Invertido: nacidos = lo cargado (a destetar + ya destetados); % derivados
                      const nacidosCiclo   = (ciclo.ternerosAlPie ?? 0) + (ciclo.ternerosDestetados ?? 0);
                      const ternNacidos    = nacidosCiclo;
                      const ternDestProyec = nacidosCiclo;
                      const tactoLinkCiclo = (criaDatos.diagnosticos ?? []).find(t => t.id === ciclo.origenTacto);
                      // El % preñez del eco recién se vuelve terneros EN la parición. Si esa
                      // parición todavía no llegó, el eco es de la parición que VIENE y NO
                      // aplica a lo que destetás hoy (eso es de la parición pasada).
                      const _ecoMesServ = tactoLinkCiclo ? (SERVICIOS_DIAG[tactoLinkCiclo.servicio]?.mesServ ?? 10) : 0;
                      const _ecoParRaw  = _ecoMesServ + 9;
                      const _ecoParAnio = tactoLinkCiclo ? (tactoLinkCiclo.anioServicio + Math.floor(_ecoParRaw / 12)) : null;
                      const _ecoParMes  = _ecoParRaw % 12;
                      const _hoyDate    = new Date();
                      const _ecoYaPario = tactoLinkCiclo && ((_ecoParAnio < _hoyDate.getFullYear()) || (_ecoParAnio === _hoyDate.getFullYear() && _ecoParMes <= _hoyDate.getMonth()));
                      const pctPreniezDer  = (tactoLinkCiclo && tactoLinkCiclo.vacasRevisadas > 0 && _ecoYaPario)
                        ? Math.round((tactoLinkCiclo.preniadas ?? 0) / tactoLinkCiclo.vacasRevisadas * 100)
                        : null;
                      const pctDesteteDer  = nacidosCiclo > 0 ? Math.round((ciclo.ternerosDestetados ?? 0) / nacidosCiclo * 100) : 0;
                      // Al pie dividido M/H (compat: si no está el split, lo deriva de pctMachos)
                      let alPieM = ciclo.ternerosAlPieMachos ?? Math.round((ciclo.ternerosAlPie ?? 0) * (ciclo.pctMachos ?? 50) / 100);
                      let alPieH = ciclo.ternerosAlPieHembras ?? Math.max(0, (ciclo.ternerosAlPie ?? 0) - alPieM);
                      // Reconciliar: el split M/H SIEMPRE debe sumar el total al pie del ciclo (fuente de verdad)
                      const _totAlPie = ciclo.ternerosAlPie ?? 0;
                      if (alPieM + alPieH !== _totAlPie && _totAlPie > 0) {
                        alPieM = Math.round(_totAlPie * (ciclo.pctMachos ?? 50) / 100);
                        alPieH = _totAlPie - alPieM;
                      }
                      const updateCiclo = (patch) => setCriaActiva(p => ({
                        ...p,
                        ciclos: (p.ciclos ?? []).map((c, i) => i === idx ? { ...c, ...patch } : c)
                      }));
                      const deleteCiclo = () => setCriaActiva(p => ({
                        ...p,
                        ciclos: (p.ciclos ?? []).filter((_, i) => i !== idx)
                      }));
                      const isDestetado = ciclo.estado === "destetado";
                      return (
                        <div key={ciclo.id} className={"border-2 rounded-2xl overflow-hidden " + (isDestetado ? "border-emerald-300 bg-emerald-50" : "border-slate-200 bg-white")}>
                          {/* Header del ciclo */}
                          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
                            <div className="flex items-center gap-2">
                              <span className={"text-xs font-black px-2 py-0.5 rounded-full " + (isDestetado ? "bg-emerald-200 text-emerald-800" : "bg-amber-100 text-amber-800")}>
                                {isDestetado ? "✅ Destetado" : "🐄 Al pie"}
                              </span>
                              <select value={ciclo.servicio} onChange={e => updateCiclo({ servicio: e.target.value })}
                                className="text-xs font-black bg-transparent text-slate-700 focus:outline-none">
                                <option value="primavera">Servicio primavera</option>
                                <option value="otoño">Servicio otoño</option>
                                <option value="verano">Servicio verano</option>
                              </select>
                            </div>
                            {ciclos.length > 1 && (
                              <button onClick={deleteCiclo} className="text-xs text-slate-300 hover:text-red-500 font-black px-1">✕</button>
                            )}
                          </div>
                          <div className="p-4 space-y-4">
                            {/* Parición */}
                            <div className="grid grid-cols-3 gap-3">
                              <div className="space-y-1">
                                <span className="text-xs text-slate-500 font-semibold">Mes parición</span>
                                <select value={ciclo.paricionMes} onChange={e => updateCiclo({ paricionMes: Number(e.target.value) })}
                                  className="w-full bg-slate-50 border-2 border-slate-200 rounded-xl px-2 py-2 text-xs font-bold text-slate-800 focus:outline-none focus:border-emerald-400">
                                  {MESES.map((m,i) => <option key={i} value={i}>{m}</option>)}
                                </select>
                              </div>
                              <div className="space-y-1">
                                <span className="text-xs text-slate-500 font-semibold">Año</span>
                                <select value={ciclo.paricionAnio} onChange={e => updateCiclo({ paricionAnio: Number(e.target.value) })}
                                  className="w-full bg-slate-50 border-2 border-slate-200 rounded-xl px-2 py-2 text-xs font-bold text-slate-800 focus:outline-none focus:border-emerald-400">
                                  {[new Date().getFullYear()-1, new Date().getFullYear(), new Date().getFullYear()+1].map(y => <option key={y} value={y}>{y}</option>)}
                                </select>
                              </div>
                              <EditField label="Meses al destete" value={ciclo.mesesDestete} onChange={v => updateCiclo({ mesesDestete: v })} step={1} suffix=" m" hint={"Destete: " + MESES_C[mesDest] + " " + anioDest} minVal={1} />
                            </div>

                            {/* Terneros al pie */}
                            <div className="grid grid-cols-2 gap-3">
                              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
                                <p className="text-xs text-slate-500 font-bold mb-2">🐂 Terneros para destetar (al pie)</p>
                                <div className="grid grid-cols-2 gap-2">
                                  <div className="bg-blue-50 rounded-lg p-2">
                                    <p className="text-[11px] text-blue-600 font-bold mb-0.5">♂ Machos</p>
                                    <input type="number" min="0" value={alPieM}
                                      onChange={e => { const m = parseInt(e.target.value)||0; updateCiclo({ ternerosAlPieMachos: m, ternerosAlPie: m + alPieH, pctMachos: (m + alPieH) > 0 ? Math.round(m / (m + alPieH) * 100) : 50 }); }}
                                      className="w-full text-xl font-black text-blue-800 bg-white border border-blue-200 rounded-lg px-2 py-1 focus:outline-none" />
                                  </div>
                                  <div className="bg-rose-50 rounded-lg p-2">
                                    <p className="text-[11px] text-rose-600 font-bold mb-0.5">♀ Hembras</p>
                                    <input type="number" min="0" value={alPieH}
                                      onChange={e => { const h = parseInt(e.target.value)||0; updateCiclo({ ternerosAlPieHembras: h, ternerosAlPie: alPieM + h, pctMachos: (alPieM + h) > 0 ? Math.round(alPieM / (alPieM + h) * 100) : 50 }); }}
                                      className="w-full text-xl font-black text-rose-800 bg-white border border-rose-200 rounded-lg px-2 py-1 focus:outline-none" />
                                  </div>
                                </div>
                                <p className="text-xs text-slate-400 mt-1.5">Total: {alPieM + alPieH} → define % preñez</p>
                              </div>
                              <div className="bg-slate-50 border border-slate-200 rounded-xl p-3">
                                <p className="text-xs text-slate-500 font-bold mb-1">📅 Destete estimado</p>
                                <p className="text-lg font-black text-slate-700">{MESES_C[mesDest]} {anioDest}</p>
                                <p className={"text-xs font-semibold " + (diasParaDest > 0 ? "text-blue-600" : "text-emerald-600")}>
                                  {diasParaDest > 0 ? "Faltan " + diasParaDest + " días" : "✅ Ya podés destetar"}
                                </p>
                              </div>
                            </div>

                            {/* % Preñez y destete */}
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                              <div className="space-y-1">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs text-slate-500 font-semibold">% Preñez</span>
                                  <span className="text-[10px] text-sky-700 font-black bg-sky-100 px-1.5 py-0.5 rounded-full">del tacto</span>
                                </div>
                                <div className="bg-emerald-50 border-2 border-emerald-200 rounded-xl px-3 py-2">
                                  {pctPreniezDer != null
                                    ? <span className="text-xl font-black text-emerald-700">{pctPreniezDer}%</span>
                                    : <span className="text-sm font-black text-slate-400">Sin datos</span>}
                                </div>
                                <p className="text-[10px] text-slate-400">{pctPreniezDer != null ? "del tacto vinculado" : (tactoLinkCiclo ? "el eco es de la parición que viene" : "sin tacto de este servicio")}</p>
                              </div>
                              <div className="space-y-1">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs text-slate-500 font-semibold">% Destete</span>
                                  <span className="text-[10px] text-emerald-700 font-black bg-emerald-100 px-1.5 py-0.5 rounded-full">auto</span>
                                </div>
                                <div className="bg-emerald-50 border-2 border-emerald-200 rounded-xl px-3 py-2">
                                  <span className="text-xl font-black text-emerald-700">{pctDesteteDer}%</span>
                                </div>
                                <p className="text-[10px] text-slate-400">{ciclo.ternerosDestetados ?? 0} ÷ {nacidosCiclo} nacidos</p>
                              </div>
                              <EditField label="Peso destete (kg)" value={ciclo.pesoDesteteKg} onChange={v => updateCiclo({ pesoDesteteKg: Math.max(100, Math.min(300, v)) })} step={5} suffix=" kg" />
                              <EditField label="% Machos" value={ciclo.pctMachos ?? 50} onChange={v => updateCiclo({ pctMachos: Math.min(100, Math.max(0, v)) })} step={1} suffix="%" hint={"Hembras: " + (100 - (ciclo.pctMachos ?? 50)) + "%"} />
                            </div>
                            {/* Proyección machos/hembras */}
                            {ternDestProyec > 0 && (
                              <div className="grid grid-cols-2 gap-2">
                                <div className="bg-blue-50 border border-blue-200 rounded-xl px-3 py-2 text-center">
                                  <p className="text-xs text-blue-600 font-bold">♂ Machos proyectados</p>
                                  <p className="font-black text-blue-800 text-xl">{Math.round(ternDestProyec * (ciclo.pctMachos ?? 50) / 100)}</p>
                                  <p className="text-xs text-blue-500">→ recría</p>
                                </div>
                                <div className="bg-rose-50 border border-rose-200 rounded-xl px-3 py-2 text-center">
                                  <p className="text-xs text-rose-600 font-bold">♀ Hembras proyectadas</p>
                                  <p className="font-black text-rose-800 text-xl">{ternDestProyec - Math.round(ternDestProyec * (ciclo.pctMachos ?? 50) / 100)}</p>
                                  <p className="text-xs text-rose-500">→ reposición / venta</p>
                                </div>
                              </div>
                            )}

                            {/* Botón destete */}
                            {!isDestetado && (
                              <DesteteParcialBtn
                                ternerosNoDestetados={ciclo.ternerosAlPie ?? 0}
                                machosAlPie={alPieM}
                                hembrasAlPie={alPieH}
                                pctMachos={ciclo.pctMachos ?? 50}
                                onDestetar={(cant, machos, hembras) => {
                                  // Tope: no se puede destetar más de lo que hay al pie (evita duplicar en recría)
                                  const m = Math.min(Math.max(0, machos),  alPieM);
                                  const h = Math.min(Math.max(0, hembras), alPieH);
                                  const totalDest  = m + h;
                                  if (totalDest < 1) { onToast("No hay terneros al pie para destetar en este ciclo.", "warn"); return; }
                                  const restM = Math.max(0, alPieM - m);
                                  const restH = Math.max(0, alPieH - h);
                                  const restantes = restM + restH;
                                  const pctRep     = criaDatos.pctReposicion ?? 30;
                                  const hembrasRep = Math.round(h * pctRep / 100);
                                  const hembrasVta = h - hembrasRep;
                                  // 1) Sacar del al pie + registrar el destete
                                  updateCiclo({
                                    ternerosAlPie: restantes,
                                    ternerosAlPieMachos: restM,
                                    ternerosAlPieHembras: restH,
                                    ternerosDestetados: (ciclo.ternerosDestetados ?? 0) + totalDest,
                                    machosDestetados: (ciclo.machosDestetados ?? 0) + m,
                                    hembrasDestetadas: (ciclo.hembrasDestetadas ?? 0) + h,
                                    estado: restantes === 0 ? "destetado" : "al_pie",
                                    fechaDesteReal: restantes === 0 ? hoyLocalISO() : ciclo.fechaDesteReal,
                                    transferidoRecria: true,
                                  });
                                  // 2) Pasar ESTE lote a Recría — exactamente lo que salió de cría (no se duplica)
                                  setRecriaActiva(p => ({
                                    ...p,
                                    ternerosLiquidaMachos:  (p.ternerosLiquidaMachos  ?? 0) + m,
                                    vaquillonaRecria:       (p.vaquillonaRecria       ?? 0) + hembrasRep,
                                    ternerosLiquidaHembras: (p.ternerosLiquidaHembras ?? 0) + hembrasVta,
                                    pesoEntradaRecria:      ciclo.pesoDesteteKg ?? p.pesoEntradaRecria ?? 187,
                                  }));
                                  // 3) Registrar en Movimientos (con datos para deshacer)
                                  setMovimientos(prev => [...prev, {
                                    id: Date.now() + Math.floor(Math.random() * 1000),
                                    tipo: "traspaso",
                                    accion: "destete-recria",
                                    label: "Destete → Recría",
                                    emoji: "🐄",
                                    fecha: hoyLocalISO(),
                                    anoGanadero,
                                    cicloId: ciclo.id ?? null,
                                    machos: m, hembras: h, hembrasRep, hembrasVta,
                                    detalle: `${totalDest} destetados (${m}♂ · ${h}♀) → Recría`,
                                  }]);
                                  onToast("✅ " + totalDest + " destetados y pasados a Recría — " + m + "♂ novillos, " + hembrasRep + "♀ reposición, " + hembrasVta + "♀ venta", "success");
                                }}
                              />
                            )}
                            {isDestetado && (
                              <div className="space-y-2">
                                <div className="bg-emerald-100 rounded-xl px-3 py-2 space-y-1">
                                  <div className="flex items-center justify-between">
                                    <span className="text-xs font-black text-emerald-800">✅ {ciclo.ternerosDestetados} destetados — {ciclo.fechaDesteReal ?? "—"}</span>
                                    <button onClick={() => {
                                        // Si ya se había transferido a recría, revertir esa suma primero
                                        if (ciclo.transferidoRecria) {
                                          const machos     = ciclo.machosDestetados ?? 0;
                                          const hembras    = ciclo.hembrasDestetadas ?? 0;
                                          const pctRep      = criaDatos.pctReposicion ?? 30;
                                          const hembrasRep  = Math.round(hembras * pctRep / 100);
                                          const hembrasVta  = hembras - hembrasRep;
                                          setRecriaActiva(p => ({
                                            ...p,
                                            ternerosLiquidaMachos:  Math.max(0, (p.ternerosLiquidaMachos  ?? 0) - machos),
                                            vaquillonaRecria:       Math.max(0, (p.vaquillonaRecria       ?? 0) - hembrasRep),
                                            ternerosLiquidaHembras: Math.max(0, (p.ternerosLiquidaHembras ?? 0) - hembrasVta),
                                          }));
                                        }
                                        updateCiclo({ estado: "al_pie", ternerosAlPie: ciclo.ternerosDestetados, ternerosAlPieMachos: ciclo.machosDestetados ?? 0, ternerosAlPieHembras: ciclo.hembrasDestetadas ?? 0, ternerosDestetados: 0, machosDestetados: 0, hembrasDestetadas: 0, fechaDesteReal: null, transferidoRecria: false });
                                      }}
                                      className="text-xs text-slate-400 hover:text-red-500 font-bold">↩ Deshacer</button>
                                  </div>
                                  <div className="flex gap-2">
                                    <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full font-bold">♂ {ciclo.machosDestetados ?? 0} machos</span>
                                    <span className="text-xs bg-rose-100 text-rose-700 px-2 py-0.5 rounded-full font-bold">♀ {ciclo.hembrasDestetadas ?? 0} hembras</span>
                                  </div>
                                </div>
                                {/* Estrategia de reposición */}
                                {(ciclo.hembrasDestetadas ?? 0) > 0 && (() => {
                                  const hembras    = ciclo.hembrasDestetadas ?? 0;
                                  const pctRep     = criaDatos.pctReposicion ?? 30;
                                  const paraReponer = Math.round(hembras * pctRep / 100);
                                  const paraVenta   = hembras - paraReponer;
                                  return (
                                    <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 space-y-2">
                                      <p className="text-xs font-black text-rose-700 uppercase tracking-widest">♀ Estrategia hembras</p>
                                      <div className="grid grid-cols-2 gap-2">
                                        <div className="bg-white rounded-xl p-2 text-center border border-rose-200">
                                          <p className="text-xs text-slate-500">Reposición ({pctRep}%)</p>
                                          <p className="text-2xl font-black text-rose-700">{paraReponer}</p>
                                          <p className="text-xs text-slate-400">→ vaquillonas</p>
                                        </div>
                                        <div className="bg-white rounded-xl p-2 text-center border border-rose-200">
                                          <p className="text-xs text-slate-500">Venta ({100-pctRep}%)</p>
                                          <p className="text-2xl font-black text-amber-600">{paraVenta}</p>
                                          <p className="text-xs text-slate-400">→ a recría / liquidar</p>
                                        </div>
                                      </div>
                                      <p className="text-xs text-slate-400">% reposición editable en Stock → Cría → % Reposición</p>
                                    </div>
                                  );
                                })()}
                                {/* Estrategia machos */}
                                {(ciclo.machosDestetados ?? 0) > 0 && (
                                  <div className="bg-blue-50 border border-blue-200 rounded-xl p-3 space-y-2">
                                    <p className="text-xs font-black text-blue-700 uppercase tracking-widest">♂ Estrategia machos</p>
                                    <div className="grid grid-cols-2 gap-2">
                                      <div className="bg-white rounded-xl p-2 text-center border border-blue-200">
                                        <p className="text-xs text-slate-500">Recría propia</p>
                                        <p className="text-2xl font-black text-blue-700">{ciclo.machosDestetados ?? 0}</p>
                                        <p className="text-xs text-slate-400">→ novillos</p>
                                      </div>
                                      <div className="bg-white rounded-xl p-2 text-center border border-blue-200">
                                        <p className="text-xs text-slate-500">Peso entrada</p>
                                        <p className="text-2xl font-black text-blue-700">{ciclo.pesoDesteteKg ?? 187} kg</p>
                                        <p className="text-xs text-slate-400">al inicio recría</p>
                                      </div>
                                    </div>
                                  </div>
                                )}


                                {ciclo.transferidoRecria && (
                                  <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2 flex items-center justify-between">
                                    <span className="text-xs font-black text-emerald-700">✅ Ya transferido a Recría</span>
                                    <button
                                      onClick={() => {
                                        // Revertir: restar del stock de recría
                                        const machos      = ciclo.machosDestetados ?? 0;
                                        const hembras     = ciclo.hembrasDestetadas ?? 0;
                                        const pctRep      = criaDatos.pctReposicion ?? 30;
                                        const hembrasRep  = Math.round(hembras * pctRep / 100);
                                        const hembrasVta  = hembras - hembrasRep;
                                        setRecriaActiva(p => ({
                                          ...p,
                                          ternerosLiquidaMachos:  Math.max(0, (p.ternerosLiquidaMachos  ?? 0) - machos),
                                          vaquillonaRecria:       Math.max(0, (p.vaquillonaRecria       ?? 0) - hembrasRep),
                                          ternerosLiquidaHembras: Math.max(0, (p.ternerosLiquidaHembras ?? 0) - hembrasVta),
                                        }));
                                        updateCiclo({ transferidoRecria: false });
                                        onToast("↩ Transferencia a Recría revertida", "warn");
                                      }}
                                      className="text-xs text-slate-400 hover:text-red-500 font-bold">↩ Deshacer</button>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
  
                  {/* Machos/hembras + reposición */}
                  <div>
                    <p className="text-xs font-black uppercase tracking-widest text-emerald-700 mb-3">Distribución destete y reposición</p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                      <div className="space-y-2">
                        <div className="flex justify-between text-xs font-bold">
                          <span className="text-blue-700">♂ Machos {criaDatos.pctMachos??50}%</span>
                          <span className="text-rose-600">♀ Hembras {100-(criaDatos.pctMachos??50)}%</span>
                        </div>
                        <div className="h-5 rounded-full overflow-hidden flex">
                          <div className="bg-blue-400 flex items-center justify-center text-white text-xs font-black transition-all" style={{width:`${criaDatos.pctMachos??50}%`}}>{criaDatos.pctMachos??50}%</div>
                          <div className="bg-rose-400 flex-1 flex items-center justify-center text-white text-xs font-black">{100-(criaDatos.pctMachos??50)}%</div>
                        </div>
                        <input type="range" min="40" max="60" step="1" value={criaDatos.pctMachos??50}
                          onChange={e=>setCriaActiva(p=>({...p,pctMachos:Number(e.target.value)}))}
                          className="w-full accent-blue-500" />
                      </div>
                      <div className="space-y-2">
                        <div className="flex justify-between text-xs font-bold">
                          <span className="text-emerald-700">🔄 Reposición {criaDatos.pctReposicion??30}%</span>
                          <span className="text-amber-700">→ Venta {100-(criaDatos.pctReposicion??30)}%</span>
                        </div>
                        <div className="h-5 rounded-full overflow-hidden flex">
                          <div className="bg-emerald-400 flex items-center justify-center text-white text-xs font-black transition-all" style={{width:`${criaDatos.pctReposicion??30}%`}}>{criaDatos.pctReposicion??30}%</div>
                          <div className="bg-amber-400 flex-1 flex items-center justify-center text-white text-xs font-black">{100-(criaDatos.pctReposicion??30)}%</div>
                        </div>
                        <input type="range" min="0" max="100" step="5" value={criaDatos.pctReposicion??30}
                          onChange={e=>setCriaActiva(p=>({...p,pctReposicion:Number(e.target.value)}))}
                          className="w-full accent-emerald-500" />
                      </div>
                    </div>
                  </div>
  
                  {/* Resumen calculado */}
                  {(() => {
                    const madres = (criaDatos.vacas||0) + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0);
                    const pren   = Math.round(madres * (criaDatos.pctPreniez??85) / 100);
                    const nacidos= Math.round(pren * (1 - (criaDatos.pctMortandadCria??2)/100));
                    const dest   = Math.round(nacidos * (criaDatos.pctDestete??75) / 100);
                    const machos = Math.round(dest * (criaDatos.pctMachos??50) / 100);
                    const hembras= dest - machos;
                    const repos  = Math.round(hembras * (criaDatos.pctReposicion??30) / 100);
                    const venta  = hembras - repos;
                    return (
                      <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                        <div><p className="text-xs text-emerald-600">Terneros nacidos</p><p className="font-black text-emerald-900 text-xl">{nacidos}</p></div>
                        <div><p className="text-xs text-emerald-600">Total destete</p><p className="font-black text-emerald-900 text-xl">{dest}</p></div>
                        <div><p className="text-xs text-blue-600">Machos → recría</p><p className="font-black text-blue-800 text-xl">{machos}</p></div>
                        <div><p className="text-xs text-amber-600">Hembras → venta</p><p className="font-black text-amber-800 text-xl">{venta}</p></div>
                      </div>
                    );
                  })()}
                  <button
                    onClick={() => onSincronizar({
                      target: "vientres",
                      descripcion: `${(criaDatos.vacas||0)+(criaDatos.vaquillonas1??criaDatos.vaquillonas??0)} madres · ${(criaDatos.vacas||0)+(criaDatos.vaquillonas1??criaDatos.vaquillonas??0) > 0 ? Math.round(totalTernerosAlPie/((criaDatos.vacas||0)+(criaDatos.vaquillonas1??criaDatos.vaquillonas??0))*100) : 0}% destete · datos reales de cría`,
                      inputs: {
                        cantidad: (criaDatos.vacas||0) + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0),
                        pesoCompra: 380,
                        precioKgCompra: (vacaStore.getState().global.precioInvernada ?? 1800),
                        precioBulto: 350000,
                        mesesRecriaPreServicio: 15,
                        anosVidaUtil: 6,
                        kgIatf: 8,
                        pctDestete: Math.round(totalTernerosAlPie / (criaDatos.vacas + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0) + (criaDatos.vaquillonas2??0)) * 100),
                        pesoTerneroDestetado: 160,
                        precioTerneroKg: 2000,
                        pesoVacaDescarte: 380,
                        precioDescarteSalidaKg: 1600,
                        kgToros: 3,
                        mesesSuplTerneras: [],
                        costoSuplTernerasMes: 12000,
                        mesesSuplVacas: [],
                        costoSuplVacasMes: 15000,
                        anosSuplementacion: 6,
                        kreepOn: false,
                        kreepMeses: 3,
                        kreepCostoMes: 8000,
                        kreepKgExtra: 15,
                      }
                    })}
                    className="mt-4 w-full flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-600 hover:to-teal-600 text-white font-black text-sm px-5 py-3 rounded-2xl shadow-md transition-all active:scale-95 group">
                    <RefreshCw size={16} className="group-hover:rotate-180 transition-transform duration-500" />
                    Simular ROI del rodeo en Proyecto Vientres
                  </button>
                </div>
              </div>
              )}
            </div>
          )}
  
          {/* ── DETALLE RECRÍA ───────────────────────────────────────────── */}
          {seccion === "stock" && subStock === "recria" && (
            <div className="sim-zoom-enter space-y-4">
              <button onClick={() => { setSnapRecria(null); setSubStock(null); }} className="flex items-center gap-2 text-slate-500 hover:text-slate-800 text-xs font-bold uppercase tracking-widest transition-colors">
                <ArrowLeft size={14} /> Volver a stock
              </button>
              <SaveUndoBar
                modificado={snapRecria !== null}
                onGuardar={async () => { await guardarEstado(vacaStore.getState().__userEmail); setSnapRecria(null); }}
                onDeshacer={deshacerRecria}
              />
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-blue-400 to-indigo-400" />
                <div className="p-5 md:p-6">
                  <p className="text-xs font-black uppercase tracking-widest text-blue-700 mb-5">Recría — detalle</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                    <EditField label="Terneros marca líquida — machos" value={reciaDatos.ternerosLiquidaMachos} onChange={v=>setRecriaActiva(p=>({...p,ternerosLiquidaMachos:v}))} hint="Destetados de la cría propia" />
                    <EditField label="Terneros marca líquida — hembras" value={reciaDatos.ternerosLiquidaHembras} onChange={v=>setRecriaActiva(p=>({...p,ternerosLiquidaHembras:v}))} hint="Candidatas a vaquillonas o venta" />
                    <EditField label="Terneros compra — machos" value={reciaDatos.ternerosCompraMachos} onChange={v=>setRecriaActiva(p=>({...p,ternerosCompraMachos:v}))} hint="Comprados para invernar" />
                    <EditField label="Terneros compra — hembras" value={reciaDatos.ternerosCompraHembras} onChange={v=>setRecriaActiva(p=>({...p,ternerosCompraHembras:v}))} hint="Compradas para recría" />
                    <EditField label="Novillos en recría" value={reciaDatos.novillos} onChange={v=>setRecriaActiva(p=>({...p,novillos:v}))} hint="En camino a terminación" />
                    <EditField label="Machos enteros" value={reciaDatos.machosEnteros??0} onChange={v=>setRecriaActiva(p=>({...p,machosEnteros:v}))} hint="Toritos jóvenes sin castrar. Se venden como invernada o pasan a feedlot." />
                    <EditField label="Vaquillona Recría" value={reciaDatos.vaquillonaRecria??0} onChange={v=>setRecriaActiva(p=>({...p,vaquillonaRecria:v}))} hint="Vaquillonas en etapa de recría" />
                    <EditField label="MEJ (Mejoramiento)" value={reciaDatos.mej??0} onChange={v=>setRecriaActiva(p=>({...p,mej:v}))} hint="Animales de mejoramiento genético" />
                    <div className="sm:col-span-2 space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <p className="text-xs text-slate-500 font-semibold">⚡ GDP Novillo invernada</p>
                        <div className="flex items-center gap-2">
                          <button onClick={()=>setGdpNovilloInv(v=>Math.max(0,Math.round((v-0.1)*10)/10))}
                            className="w-7 h-7 rounded-lg bg-blue-700 text-white font-black flex items-center justify-center text-xs active:scale-95">−</button>
                          <div className="flex-1 bg-blue-50 border-2 border-blue-200 rounded-xl text-center py-1">
                            <span className="font-mono font-black text-base text-blue-800">{gdpNovilloInv.toFixed(1)}</span>
                            <span className="text-xs text-blue-600 ml-1">kg/d</span>
                          </div>
                          <button onClick={()=>setGdpNovilloInv(v=>Math.min(1.5,Math.round((v+0.1)*10)/10))}
                            className="w-7 h-7 rounded-lg bg-blue-700 text-white font-black flex items-center justify-center text-xs active:scale-95">+</button>
                        </div>
                        <input type="range" min="0" max="1.5" step="0.1" value={gdpNovilloInv}
                          onChange={e=>setGdpNovilloInv(Math.round(parseFloat(e.target.value)*10)/10)}
                          className="w-full accent-blue-500"/>
                      </div>
                      <div className="space-y-1">
                        <p className="text-xs text-slate-500 font-semibold">⚡ GDP Vaquillona desc.</p>
                        <div className="flex items-center gap-2">
                          <button onClick={()=>setGdpVaquillonaDesc(v=>Math.max(0,Math.round((v-0.1)*10)/10))}
                            className="w-7 h-7 rounded-lg bg-rose-700 text-white font-black flex items-center justify-center text-xs active:scale-95">−</button>
                          <div className="flex-1 bg-rose-50 border-2 border-rose-200 rounded-xl text-center py-1">
                            <span className="font-mono font-black text-base text-rose-800">{gdpVaquillonaDesc.toFixed(1)}</span>
                            <span className="text-xs text-rose-600 ml-1">kg/d</span>
                          </div>
                          <button onClick={()=>setGdpVaquillonaDesc(v=>Math.min(1.5,Math.round((v+0.1)*10)/10))}
                            className="w-7 h-7 rounded-lg bg-rose-700 text-white font-black flex items-center justify-center text-xs active:scale-95">+</button>
                        </div>
                        <input type="range" min="0" max="1.5" step="0.1" value={gdpVaquillonaDesc}
                          onChange={e=>setGdpVaquillonaDesc(Math.round(parseFloat(e.target.value)*10)/10)}
                          className="w-full accent-rose-500"/>
                      </div>
                    </div>
                  </div>
                  <EditField label="% Mortandad recría" value={reciaDatos.pctMortandadRecria??2} onChange={v=>setRecriaActiva(p=>({...p,pctMortandadRecria:Math.min(10,Math.max(0,v))}))} step={0.5} suffix="%" hint="0% a 10% · afecta rendimiento" />

                  {/* ── Reposición — costo de compra del ciclo ── */}
                  <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-4 space-y-3">
                    <p className="text-xs font-black uppercase tracking-widest text-amber-700">🔄 Reposición — compra de terneros</p>
                    <p className="text-xs text-amber-600">Cargá cuántos terneros compraste externamente y a qué precio para cerrar el ciclo anual. Impacta directamente en el margen de Recría.</p>
                    <div className="rounded-xl px-3 py-2.5 flex justify-between items-center" style={{ background: "#fff", border: "1px solid #E6EBE5" }}>
                      <div>
                        <p className="text-xs font-bold text-slate-600">Cabezas compradas</p>
                        <p className="text-[10px] text-slate-400">= Terneros compra machos + hembras (arriba)</p>
                      </div>
                      <p className="text-2xl font-black text-amber-700 font-mono">{cabCompradasRecria}</p>
                    </div>
                    <EditField label="Peso entrada (kg/cab)" value={reciaDatos.pesoEntradaRecria??180} onChange={v=>setRecriaActiva(p=>({...p,pesoEntradaRecria:Math.max(100,v)}))} step={5} suffix="kg" hint="Peso promedio al ingreso a recría" />
                    <EditField label="Precio de compra ($/kg)" value={reciaDatos.precioCompraKgRecria??0} onChange={v=>setRecriaActiva(p=>({...p,precioCompraKgRecria:Math.max(0,v)}))} step={50} prefix="$" hint="Precio ternero entrada · 0 = solo destete propio" />
                    {cabCompradasRecria > 0 && (reciaDatos.precioCompraKgRecria??0) > 0 && (
                      <div className="bg-white rounded-xl px-3 py-2 flex justify-between items-center border border-amber-200">
                        <span className="text-xs text-amber-700 font-bold">Costo reposición total</span>
                        <span className="font-black text-amber-800">${Math.round((reciaDatos.cabCompradasRecria??0) * (reciaDatos.pesoEntradaRecria??180) * (reciaDatos.precioCompraKgRecria??0)).toLocaleString("es-AR")}</span>
                      </div>
                    )}
                  </div>
                  </div>
                  <div className="mt-5 p-4 bg-blue-50 border border-blue-200 rounded-2xl space-y-2">
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                      {[
                        ["Total recría", reciaDatos.ternerosLiquidaMachos+reciaDatos.ternerosLiquidaHembras+reciaDatos.ternerosCompraMachos+reciaDatos.ternerosCompraHembras+reciaDatos.novillos],
                        ["Marca líquida", reciaDatos.ternerosLiquidaMachos+reciaDatos.ternerosLiquidaHembras],
                        ["Compra", reciaDatos.ternerosCompraMachos+reciaDatos.ternerosCompraHembras],
                        ["Novillos", reciaDatos.novillos],
                      ].map(([l,v]) => (
                        <div key={l}><p className="text-xs text-blue-600">{l}</p><p className="font-black text-blue-900 text-xl">{v}</p></div>
                      ))}
                    </div>
                    {(reciaDatos.ternerosLiquidaMachos+reciaDatos.ternerosLiquidaHembras) > 0 && (
                      <div className="flex items-center gap-2 bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
                        <span className="text-sm">✓</span>
                        <p className="text-xs text-emerald-700 font-semibold">
                          {reciaDatos.ternerosLiquidaMachos+reciaDatos.ternerosLiquidaHembras} terneros destetados en recría —
                          {reciaDatos.ternerosLiquidaMachos}M + {reciaDatos.ternerosLiquidaHembras}H
                        </p>
                      </div>
                    )}
                    {(reciaDatos.ternerosLiquidaMachos+reciaDatos.ternerosLiquidaHembras) === 0 && (
                      <p className="text-xs text-slate-400 text-center">Sin marca líquida — destetá desde Cría para agregar terneros</p>
                    )}
                  </div>
                  <button
                      onClick={() => onSincronizar({
                        target: "poder",
                        descripcion: `${reciaDatos.ternerosCompraMachos+reciaDatos.ternerosCompraHembras > 0 ? reciaDatos.ternerosCompraMachos+reciaDatos.ternerosCompraHembras+" terneros compra" : "nueva compra"} · simulando poder de compra`,
                        venta: {
                          cantidad: Math.max(1, reciaDatos.ternerosCompraMachos + reciaDatos.ternerosCompraHembras),
                          pesoPromedio: 180,
                          precioKg: (vacaStore.getState().global.precioNovilloInvernada ?? vacaStore.getState().global.precioNovilloInmag ?? 2200),
                        }
                      })}
                      className="mt-4 w-full flex items-center justify-center gap-2 bg-gradient-to-r from-blue-500 to-indigo-500 hover:from-blue-600 hover:to-indigo-600 text-white font-black text-sm px-5 py-3 rounded-2xl shadow-md transition-all active:scale-95 group">
                      <RefreshCw size={16} className="group-hover:rotate-180 transition-transform duration-500" />
                      Simular compra en Poder de Compra
                    </button>
                </div>
              </div>

              {/* ── Panel Venta / Feedlot ────────────────────────────────── */}
              {(() => {
                const totalRecria = reciaDatos.ternerosLiquidaMachos + reciaDatos.ternerosCompraMachos + reciaDatos.novillos;
                if (totalRecria === 0) return null;

                const CATS = [
                  { key:"ternerosLiquidaMachos", label:"Terneros marca M",  icon:"🐄", color:"emerald", peso: pesoTerneroAlCierre,    pesoEntrada: pesoDestete2,                        gdp: gdpNovilloInv   },
                  { key:"ternerosCompraMachos",  label:"Terneros compra M", icon:"🛒", color:"blue",    peso: pesoNovilloInvAlCierre, pesoEntrada: reciaDatos.pesoEntradaRecria ?? 180, gdp: gdpNovilloInv   },
                  { key:"novillos",              label:"Novillos",          icon:"🐂", color:"amber",   peso: pesoNovilloInvAlCierre, pesoEntrada: reciaDatos.pesoEntradaRecria ?? 200, gdp: gdpNovilloFaena },
                ].filter(c => reciaDatos[c.key] > 0);

                return (
                  <div className="bg-white rounded-3xl overflow-hidden border border-[#E6EBE5]">
                    <div className="h-1.5 bg-gradient-to-r from-blue-400 to-amber-400"/>
                    <div className="p-5 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-slate-600">🐂 Decisión de venta / feedlot</p>
                      <p className="text-xs text-slate-400">Elegí cuántos animales querés vender como invernada o mandar a feedlot, y simulá en el calculador.</p>

                      {CATS.map(cat => {
                        const total = reciaDatos[cat.key];
                        return (
                          <div key={cat.key} className={`border-2 border-${cat.color}-100 bg-${cat.color}-50 rounded-2xl p-4 space-y-3`}>
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-2">
                                <span>{cat.icon}</span>
                                <p className={`text-xs font-black uppercase tracking-widest text-${cat.color}-700`}>{cat.label}</p>
                              </div>
                              <div className="text-right">
                                <p className="text-xs text-slate-400">Stock: <b className="text-slate-700">{total} cab</b></p>
                                <p className="text-xs text-slate-400">Entrada: <b className="text-slate-600">{cat.pesoEntrada} kg</b> → Peso est.: <b className="text-slate-700">{cat.peso} kg/cab</b></p>
                              </div>
                            </div>

                            {/* Botones directos al simulador */}
                            <div className="grid grid-cols-2 gap-2">
                              <button
                                onClick={() => onSincronizar({
                                  target: "invernada",
                                  descripcion: `${total} ${cat.label} · ${cat.peso} kg · invernada vs feedlot`,
                                  base: { cantidad: total, pesoIngreso: cat.pesoEntrada, precioCompraKg: 1800 },
                                })}
                                className="flex items-center justify-center gap-1.5 bg-white border-2 border-emerald-300 hover:bg-emerald-50 text-emerald-700 font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95 group">
                                <RefreshCw size={12} className="group-hover:rotate-180 transition-transform"/>
                                🌿 Simular invernada
                              </button>
                              <button
                                onClick={() => onSincronizar({
                                  target: "poder",
                                  descripcion: `Venta ${total} ${cat.label} ${cat.peso}kg → simular reposición`,
                                  venta: { cantidad: total, pesoPromedio: cat.peso, precioKg: (vacaStore.getState().global.precioNovilloInvernada ?? vacaStore.getState().global.precioNovilloInmag ?? 2200) },
                                })}
                                className="flex items-center justify-center gap-1.5 bg-white border-2 border-blue-300 hover:bg-blue-50 text-blue-700 font-black text-xs px-3 py-2.5 rounded-xl transition-all active:scale-95 group">
                                <RefreshCw size={12} className="group-hover:rotate-180 transition-transform"/>
                                💰 Simular reposición
                              </button>
                            </div>

                            {/* Barra para elegir cuántos a feedlot vs invernada */}
                            <div className="space-y-1.5">
                              <div className="flex justify-between text-xs font-bold">
                                <span className="text-emerald-600">🌿 Invernada: {total - Math.round(total * (reciaDatos[cat.key + "_feedlotPct"] || 0) / 100)} cab</span>
                                <span className="text-amber-600">🏭 Feedlot: {Math.round(total * (reciaDatos[cat.key + "_feedlotPct"] || 0) / 100)} cab</span>
                              </div>
                              <div className="h-4 rounded-full overflow-hidden flex">
                                <div className="bg-emerald-400 transition-all flex items-center justify-center text-white text-xs font-black"
                                  style={{width:`${100-(reciaDatos[cat.key+"_feedlotPct"]||0)}%`}}>
                                  {100-(reciaDatos[cat.key+"_feedlotPct"]||0)}%
                                </div>
                                <div className="bg-amber-400 flex-1 flex items-center justify-center text-white text-xs font-black">
                                  {reciaDatos[cat.key+"_feedlotPct"]||0}%
                                </div>
                              </div>
                              <input type="range" min="0" max="100" step="10"
                                value={reciaDatos[cat.key+"_feedlotPct"]||0}
                                onChange={e=>setRecriaActiva(p=>({...p,[cat.key+"_feedlotPct"]:Number(e.target.value)}))}
                                className="w-full accent-amber-500"/>
                              <div className="grid grid-cols-2 gap-2 mt-1">
                                <button
                                  disabled={total - Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100) === 0}
                                  onClick={() => onSincronizar({
                                    target: "invernada",
                                    descripcion: `${total - Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100)} ${cat.label} invernada directa`,
                                    base: {
                                      cantidad: total - Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100),
                                      pesoIngreso: cat.pesoEntrada, precioCompraKg: 1800,
                                    },
                                  })}
                                  className="text-xs bg-emerald-500 disabled:opacity-40 hover:bg-emerald-600 text-white font-black px-3 py-2 rounded-xl transition-all active:scale-95">
                                  Simular {total - Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100)} como invernada
                                </button>
                                <button
                                  disabled={Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100) === 0}
                                  onClick={() => onSincronizar({
                                    target: "invernada",
                                    descripcion: `${Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100)} ${cat.label} a feedlot`,
                                    base: {
                                      cantidad: Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100),
                                      pesoIngreso: cat.pesoEntrada, precioCompraKg: 1800,
                                    },
                                  })}
                                  className="text-xs bg-amber-500 disabled:opacity-40 hover:bg-amber-600 text-white font-black px-3 py-2 rounded-xl transition-all active:scale-95">
                                  Simular {Math.round(total*(reciaDatos[cat.key+"_feedlotPct"]||0)/100)} a feedlot
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
            </div>
          )}
  
          {/* ── DETALLE TERMINACIÓN ──────────────────────────────────────── */}
          {seccion === "stock" && subStock === "terminacion" && (
            <div className="sim-zoom-enter space-y-4">
              <button onClick={() => { setSnapTerminacion(null); setSubStock(null); }} className="flex items-center gap-2 text-slate-500 hover:text-slate-800 text-xs font-bold uppercase tracking-widest transition-colors">
                <ArrowLeft size={14} /> Volver a stock
              </button>
              <SaveUndoBar
                modificado={snapTerminacion !== null}
                onGuardar={async () => { await guardarEstado(vacaStore.getState().__userEmail); setSnapTerminacion(null); }}
                onDeshacer={deshacerTerminacion}
              />
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-amber-400 to-orange-400" />
                <div className="p-5 md:p-6 space-y-5">
                  <p className="text-xs font-black uppercase tracking-widest text-amber-700">Terminación — detalle</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                    <EditField label="Novillos en campo" value={terminacionDatos.novillosCampo} onChange={v=>setTermActiva(p=>({...p,novillosCampo:v}))} />
                    <EditField label="Novillos en feedlot" value={terminacionDatos.novillosFeedlot} onChange={v=>setTermActiva(p=>({...p,novillosFeedlot:v}))} />
                    <EditField label="MEJ Terminación" value={terminacionDatos.mejTerminacion??0} onChange={v=>setTermActiva(p=>({...p,mejTerminacion:v}))} hint="Mejoramiento en terminación" />
                    <EditField label="Vaca Engorde" value={terminacionDatos.vacaEngorde??0} onChange={v=>setTermActiva(p=>({...p,vacaEngorde:v}))} hint="Vacas CUT transferidas de Cría" />
                    <EditField label="Vaq Engorde" value={terminacionDatos.vaqEngorde??0} onChange={v=>setTermActiva(p=>({...p,vaqEngorde:v}))} hint="Vaq Rechazo transferidas de Cría" />
                    <EditField label="Peso promedio (kg)" value={terminacionDatos.pesoPromedioKg} onChange={v=>setTermActiva(p=>({...p,pesoPromedioKg:v}))} step={5} suffix=" kg" />
                    <EditField label="Días para venta" value={terminacionDatos.diasRestantes} onChange={v=>setTermActiva(p=>({...p,diasRestantes:v}))} suffix=" días" />
                    <div className="space-y-1">
                    <p className="text-xs text-slate-500 font-semibold">⚡ GDP Feedlot / terminación</p>
                    <div className="flex items-center gap-2">
                      <button onClick={()=>setGdpNovilloFaena(v=>Math.max(0,Math.round((v-0.1)*10)/10))}
                        className="w-8 h-8 rounded-lg bg-amber-700 text-white font-black flex items-center justify-center text-sm active:scale-95">−</button>
                      <div className="flex-1 bg-amber-50 border-2 border-amber-200 rounded-xl text-center py-1.5">
                        <span className="font-mono font-black text-lg text-amber-800">{gdpNovilloFaena.toFixed(1)}</span>
                        <span className="text-xs text-amber-600 ml-1">kg/día</span>
                      </div>
                      <button onClick={()=>setGdpNovilloFaena(v=>Math.min(1.5,Math.round((v+0.1)*10)/10))}
                        className="w-8 h-8 rounded-lg bg-amber-700 text-white font-black flex items-center justify-center text-sm active:scale-95">+</button>
                    </div>
                    <input type="range" min="0" max="1.5" step="0.1" value={gdpNovilloFaena}
                      onChange={e=>setGdpNovilloFaena(Math.round(parseFloat(e.target.value)*10)/10)}
                      className="w-full accent-amber-500"/>
                    <p className="text-xs text-slate-400 italic">Típico feedlot: 1.1 kg/día</p>
                  </div>
                  <EditField label="% Mortandad feedlot" value={terminacionDatos.pctMortandadFeedlot??2} onChange={v=>setTermActiva(p=>({...p,pctMortandadFeedlot:Math.min(10,Math.max(0,v))}))} step={0.5} suffix="%" hint="0% a 10% · afecta rendimiento" />
                  </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-2">
                    <button
                      onClick={() => onSincronizar({
                        target: "poder",
                        descripcion: `${terminacionDatos.novillosCampo+terminacionDatos.novillosFeedlot} novillos ${terminacionDatos.pesoPromedioKg} kg · ¿cuántos terneros puedo reponer?`,
                        venta: {
                          cantidad: terminacionDatos.novillosCampo + terminacionDatos.novillosFeedlot,
                          pesoPromedio: terminacionDatos.pesoPromedioKg,
                          precioKg: (vacaStore.getState().global.precioNovilloInvernada ?? vacaStore.getState().global.precioNovilloInmag ?? 2200),
                        }
                      })}
                      className="flex items-center justify-center gap-2 bg-gradient-to-r from-slate-800 to-slate-700 hover:from-slate-700 hover:to-slate-600 text-white font-black text-xs px-4 py-3 rounded-2xl shadow-md transition-all active:scale-95 group">
                      <RefreshCw size={14} className="group-hover:rotate-180 transition-transform duration-500" />
                      ¿Cuántos terneros repongo?
                    </button>
                    <button
                      onClick={() => onSincronizar({
                        target: "invernada",
                        descripcion: `${terminacionDatos.novillosCampo+terminacionDatos.novillosFeedlot} novillos · ${terminacionDatos.pesoPromedioKg} kg · campo vs feedlot`,
                        base: {
                          cantidad: terminacionDatos.novillosCampo + terminacionDatos.novillosFeedlot,
                          pesoIngreso: terminacionDatos.pesoPromedioKg,
                          precioCompraKg: 1800,
                        }
                      })}
                      className="flex items-center justify-center gap-2 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white font-black text-xs px-4 py-3 rounded-2xl shadow-md transition-all active:scale-95 group">
                      <RefreshCw size={14} className="group-hover:rotate-180 transition-transform duration-500" />
                      Comparar campo vs feedlot
                    </button>
                  </div>
                {terminacionDatos.novillosFeedlot > 0 && (
                    <div className="section-amber rounded-2xl border-2 p-4 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-amber-700">Costos feedlot</p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
                        <EditField label="Comida / cab / día" value={terminacionDatos.costoComidaDia} onChange={v=>setTerminacion(p=>({...p,costoComidaDia:v}))} step={500} prefix="$" usdVal={usd(terminacionDatos.costoComidaDia)} />
                        <EditField label="Hotelería / cab / día" value={terminacionDatos.costoHoteleriaDia} onChange={v=>setTerminacion(p=>({...p,costoHoteleriaDia:v}))} step={100} prefix="$" usdVal={usd(terminacionDatos.costoHoteleriaDia)} />
                      </div>
                      <div className="bg-white rounded-xl border border-amber-200 p-3 grid grid-cols-3 gap-3 text-center">
                        <div><p className="text-xs text-amber-600">Costo/cab/día</p><p className="font-black text-amber-900">{fmtMoney(terminacionDatos.costoComidaDia+terminacionDatos.costoHoteleriaDia)}</p><p className="text-xs text-emerald-600">{usd(terminacionDatos.costoComidaDia+terminacionDatos.costoHoteleriaDia)}</p></div>
                        <div><p className="text-xs text-amber-600">Costo mensual total</p><p className="font-black text-amber-900">{fmtMoney(feedlotMes)}</p><p className="text-xs text-emerald-600">{usd(feedlotMes)}</p></div>
                        <div><p className="text-xs text-amber-600">Hasta venta ({terminacionDatos.diasRestantes}d)</p><p className="font-black text-amber-900">{fmtMoney(terminacionDatos.novillosFeedlot*(terminacionDatos.costoComidaDia+terminacionDatos.costoHoteleriaDia)*terminacionDatos.diasRestantes)}</p><p className="text-xs text-emerald-600">{usd(terminacionDatos.novillosFeedlot*(terminacionDatos.costoComidaDia+terminacionDatos.costoHoteleriaDia)*terminacionDatos.diasRestantes)}</p></div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* ── EXPORTACIÓN ─────────────────────────────────────────── */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-purple-400 to-indigo-500"/>
                <div className="p-5 space-y-5">
                  <div className="flex items-center gap-3">
                    <span className="text-2xl">🌎</span>
                    <div>
                      <p className="text-xs font-black uppercase tracking-widest text-purple-700">Exportación</p>
                      <p className="text-xs text-slate-400">Dólar oficial: ${fmtMoney(dolarExp).replace("$","")} · Retenciones: {retencionPct}%</p>
                    </div>
                  </div>

                  {/* Cuota Hilton */}
                  <div className="bg-purple-50 border border-purple-200 rounded-2xl p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-black uppercase tracking-widest text-purple-700">🥩 Cuota Hilton — terminación a pasto</p>
                      {cabHilton > 0 && <span className={`text-xs font-black px-2 py-0.5 rounded-full ${hiltonMargen >= 0 ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700"}`}>{fmtMoney(hiltonMargen)}</span>}
                    </div>
                    <p className="text-xs text-purple-600">Cortes premium enfriados. Tipificación EUROP. Mín 221 kg res. Habilitación SENASA exportación.</p>
                    <EditField label="Cabezas Hilton" value={terminacionDatos.novillosHilton??0} onChange={v=>setTermActiva(p=>({...p,novillosHilton:Math.max(0,v)}))} step={1} hint="Novillos en terminación a pasto para Cuota Hilton" />
                    {(terminacionDatos.novillosHilton??0) > 0 && (<>
                      <div className="grid grid-cols-2 gap-3">
                        <EditField label="Peso entrada (kg)" value={terminacionDatos.hiltonPesoEntrada??380} onChange={v=>setTermActiva(p=>({...p,hiltonPesoEntrada:v}))} step={5} suffix="kg" />
                        <EditField label="Días terminación" value={terminacionDatos.hiltonDias??120} onChange={v=>setTermActiva(p=>({...p,hiltonDias:v}))} step={10} suffix="d" hint="Mín 90-120 días" />
                        <EditField label="GDP a pasto (kg/día)" value={terminacionDatos.hiltonGdp??0.7} onChange={v=>setTermActiva(p=>({...p,hiltonGdp:v}))} step={0.05} suffix="kg/d" />
                        <EditField label="Rendimiento res (%)" value={terminacionDatos.hiltonRendRes??60} onChange={v=>setTermActiva(p=>({...p,hiltonRendRes:v}))} step={1} suffix="%" hint="58-62% típico" />
                        <EditField label="Precio USD/ton res" value={terminacionDatos.hiltonPrecioUSDton??8000} onChange={v=>setTermActiva(p=>({...p,hiltonPrecioUSDton:v}))} step={100} prefix="U$S" suffix="/ton" hint="Con hueso. Negociado con frigorífico." />
                        <EditField label="Costo pasto/mes/cab" value={terminacionDatos.hiltonCostoPasto??0} onChange={v=>setTermActiva(p=>({...p,hiltonCostoPasto:v}))} step={1000} prefix="$" hint="0 si es campo propio" />
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-center bg-white rounded-xl p-3">
                        <div><p className="text-xs text-purple-500">Peso final</p><p className="font-black text-purple-800">{Math.round(hiltonPesoFinal)} kg</p></div>
                        <div><p className="text-xs text-purple-500">Kg res/cab</p><p className="font-black text-purple-800">{Math.round(hiltonKgRes)} kg</p></div>
                        <div><p className="text-xs text-purple-500">Ingreso neto (s/ret)</p><p className="font-black text-emerald-700">{fmtMoney(hiltonIngresoPesos)}</p></div>
                        <div><p className="text-xs text-purple-500">USD/cab</p><p className="font-black text-blue-700">U$S {Math.round(hiltonIngresoUSD / Math.max(1,cabHilton)).toLocaleString("es-AR")}</p></div>
                        <div><p className="text-xs text-purple-500">USD total</p><p className="font-black text-blue-800">U$S {Math.round(hiltonIngresoUSD).toLocaleString("es-AR")}</p></div>
                        <div><p className="text-xs text-purple-500">Margen</p><p className={`font-black ${hiltonMargen >= 0 ? "text-emerald-700" : "text-red-600"}`}>{fmtMoney(hiltonMargen)}</p></div>
                      </div>
                    </>)}
                  </div>

                  {/* UE 481 */}
                  <div className="bg-indigo-50 border border-indigo-200 rounded-2xl p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-black uppercase tracking-widest text-indigo-700">🏭 Cuota 481 UE — feedlot certificado</p>
                      {cabUE481 > 0 && <span className={`text-xs font-black px-2 py-0.5 rounded-full ${ue481Margen >= 0 ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700"}`}>{fmtMoney(ue481Margen)}</span>}
                    </div>
                    <p className="text-xs text-indigo-600">Feedlot certificado UE. Mín 100 días. Mín 320 kg al ingreso. Sin hormonas. Certificación específica.</p>
                    <EditField label="Cabezas UE 481" value={terminacionDatos.novillosUE481??0} onChange={v=>setTermActiva(p=>({...p,novillosUE481:Math.max(0,v)}))} step={1} hint="Novillos en feedlot certificado UE" />
                    {(terminacionDatos.novillosUE481??0) > 0 && (<>
                      <div className="grid grid-cols-2 gap-3">
                        <EditField label="Peso entrada (kg)" value={terminacionDatos.ue481PesoEntrada??340} onChange={v=>setTermActiva(p=>({...p,ue481PesoEntrada:v}))} step={5} suffix="kg" hint="Mín 320 kg" />
                        <EditField label="Días feedlot" value={terminacionDatos.ue481Dias??100} onChange={v=>setTermActiva(p=>({...p,ue481Dias:v}))} step={5} suffix="d" hint="Mín 100 días UE" />
                        <EditField label="GDP feedlot (kg/día)" value={terminacionDatos.ue481Gdp??1.1} onChange={v=>setTermActiva(p=>({...p,ue481Gdp:v}))} step={0.05} suffix="kg/d" />
                        <EditField label="Rendimiento res (%)" value={terminacionDatos.ue481RendRes??58} onChange={v=>setTermActiva(p=>({...p,ue481RendRes:v}))} step={1} suffix="%" />
                        <EditField label="Precio USD/ton res UE" value={terminacionDatos.ue481PrecioUSDton??7000} onChange={v=>setTermActiva(p=>({...p,ue481PrecioUSDton:v}))} step={100} prefix="U$S" suffix="/ton" />
                        <EditField label="Ración (kg MS/cab/día)" value={terminacionDatos.ue481RacionKgDia??8} onChange={v=>setTermActiva(p=>({...p,ue481RacionKgDia:v}))} step={0.5} suffix="kg/d" />
                        <EditField label="Precio ración ($/ton)" value={terminacionDatos.ue481PrecioRacionTon??80000} onChange={v=>setTermActiva(p=>({...p,ue481PrecioRacionTon:v}))} step={5000} prefix="$" suffix="/ton" />
                        <EditField label="Hotelería ($/cab/día)" value={terminacionDatos.ue481Hoteleria??0} onChange={v=>setTermActiva(p=>({...p,ue481Hoteleria:v}))} step={100} prefix="$" hint="0 si feedlot propio" />
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-center bg-white rounded-xl p-3">
                        <div><p className="text-xs text-indigo-500">Peso final</p><p className="font-black text-indigo-800">{Math.round(ue481PesoFinal)} kg</p></div>
                        <div><p className="text-xs text-indigo-500">Kg res/cab</p><p className="font-black text-indigo-800">{Math.round(ue481KgRes)} kg</p></div>
                        <div><p className="text-xs text-indigo-500">Ingreso neto (s/ret)</p><p className="font-black text-emerald-700">{fmtMoney(ue481IngresoPesos)}</p></div>
                        <div><p className="text-xs text-indigo-500">USD/cab</p><p className="font-black text-blue-700">U$S {Math.round(ue481IngresoUSD / Math.max(1,cabUE481)).toLocaleString("es-AR")}</p></div>
                        <div><p className="text-xs text-indigo-500">Costo ración total</p><p className="font-black text-red-600">{fmtMoney(ue481CostoRacion)}</p></div>
                        <div><p className="text-xs text-indigo-500">Margen</p><p className={`font-black ${ue481Margen >= 0 ? "text-emerald-700" : "text-red-600"}`}>{fmtMoney(ue481Margen)}</p></div>
                      </div>
                    </>)}
                  </div>
                </div>
              </div>
            </div>
          )}
  
          {/* ══════════════════════════════════════════════════════════════
              COSTOS ESTRUCTURA
          ══════════════════════════════════════════════════════════════ */}
          {/* ══ MOVIMIENTOS ══════════════════════════════════════════════ */}
          {seccion === "movimientos" && (
            <>
            <VistaMovimientos
              movimientos={movimientos}
              setMovimientos={setMovimientos}
              onDeshacerMovimiento={anoViendo ? null : deshacerMovimiento}
              onAplicarStock={anoViendo ? null : aplicarStockMovimiento}
              movimientosAnio={movimientosAnio}
              kgVendidosTotal={kgVendidosTotal}
              ingresoVentas={ingresoVentas}
              costoCompras={costoCompras}
              kgHaAct={kgHaAct}
              totalDestete={totalDestete}
              reciaDatos={reciaDatos}
              terminacionDatos={terminacionDatos}
              hectareas={hectareas}
              anoGanadero={anoGanadero}
              hoy={hoy}
              global={global}
              onToast={onToast}
            />
            {/* ── Listado de tactos / ecografías ─────────────────────────── */}
            <div className="mt-6 rounded-3xl bg-white border-2 border-sky-100 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <p className="text-sm font-black text-sky-800">🔬 Tactos / Ecografías</p>
                {!anoViendo && (
                  <button onClick={() => { setSeccion("stock"); setSubStock("cria"); setCriaTab("diagnostico"); }}
                    className="text-xs font-black px-3 py-1.5 bg-sky-600 text-white rounded-xl hover:bg-sky-700 transition-all">+ Nueva</button>
                )}
              </div>
              {(criaDatos.diagnosticos ?? []).length === 0 ? (
                <p className="text-xs text-slate-400 py-3 text-center">No hay tactos cargados todavía.</p>
              ) : (
                <div className="space-y-2">
                  {(criaDatos.diagnosticos ?? []).map((d) => {
                    const pct = d.vacasRevisadas > 0 ? Math.round((d.preniadas || 0) / d.vacasRevisadas * 100) : 0;
                    const srv = SERVICIOS_DIAG[d.servicio] || SERVICIOS_DIAG.primavera;
                    return (
                      <div key={d.id} className="flex items-center justify-between gap-2 rounded-2xl border border-slate-100 bg-slate-50 p-3">
                        <div className="min-w-0">
                          <p className="text-sm font-black text-slate-700 truncate">{d.tipo === "eco" ? "📡 Eco" : "✋ Tacto"} · {srv.label} {d.anioServicio}</p>
                          <p className="text-[11px] text-slate-400">{d.fecha} · {d.preniadas || 0}/{d.vacasRevisadas || 0} preñadas · {pct}% · rechazo {d.rechazo || 0}{d.nacidosPasados ? " · ✅ en rodeo" : ""}</p>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button onClick={() => { setSeccion("stock"); setSubStock("cria"); setCriaTab("diagnostico"); }}
                            className="text-xs font-black px-2.5 py-1.5 bg-white border-2 border-slate-200 rounded-lg text-slate-600 hover:border-sky-300 transition-all" title="Editar">✏️</button>
                          {!anoViendo && (
                            <button onClick={() => { if (window.confirm("¿Borrar este tacto? Si lo pasaste al rodeo, también se saca de ahí.")) { setCriaActiva((p) => ({ ...p, diagnosticos: (p.diagnosticos ?? []).filter((x) => x.id !== d.id), ciclos: (p.ciclos ?? []).filter((c) => c.origenTacto !== d.id) })); onToast && onToast("🗑 Tacto borrado", "success"); } }}
                              className="text-xs font-black px-2.5 py-1.5 bg-white border-2 border-slate-200 rounded-lg text-rose-500 hover:border-rose-300 transition-all" title="Borrar">🗑</button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            </>
          )}

          {seccion === "rendimiento" && (
            <div className="space-y-5 sim-zoom-enter">
              <SaveUndoBar
                modificado={snapGlobal !== null}
                onGuardar={async () => { await guardarEstado(vacaStore.getState().__userEmail); setSnapGlobal(null); }}
                onDeshacer={deshacerGlobal}
              />

              {/* ── Margen bruto por actividad ──────────────────────────── */}
              <MargenActividad
                ingresoCria={ingresoCria} ingresoRecria={ingresoRecria} ingresoTerm={ingresoTerm}
                sanidadCria={sanidadCria} sanidadRec={sanidadRec} sanidadTerm={sanidadTerm}
                margenCria={margenBrutoCria} margenRec={margenBrutoRec} margenTerm={margenBrutoTerm}
                margenTotal={margenBrutoTotal}
                cabCria={cabCria} cabRec={cabRec} cabTerm={cabTerm}
                cabDestetados={cabDestetados} pesoDestete2={pesoDestete2} precioInvKg={precioInvKg}
                cabRecriaSale={cabRecriaSale} pesoRecria={pesoRecria} precioNovKg={precioNovKg} precioNovInvKg={precioNovInvKg}
                cabTermSale={cabTermSale} pesoTerm={pesoTerm}
                costoOportunidadAnual={costoOportunidadAnual} gastoComercial={gastoComercial} costoTierraAnual={costoTierraAnual} pctComercial={pctComercial} alquilerKgHa={alquilerKgHa}
                sanidadPorCabAnio={campoStore.sanidadPorCabAnio}
                totalCabAct={totalCabAct}
                terminacionDatos={terminacionDatos}
                costoReposicionTotal={costoReposicionTotal}
                costoReposicionExterna={costoReposicionExterna}
                costoReposicionPropia={costoReposicionPropia}
                cabCompradasRecria={cabCompradasRecria}
                pesoEntradaRecria={pesoEntradaRecria}
                precioCompraRecria={precioCompraRecria}
                cabPropiaRecria={cabPropiaRecria}
                ingresoPastaje={ingresoPastaje}
                kgPastaje={kgPastaje}
                cabPastaje={cabPastaje}
                margenExport={margenBrutoExport}
                ingresoExport={ingresoExport}
                costoExport={costoExport}
                hiltonMargen={hiltonMargen}
                hiltonIngresoPesos={hiltonIngresoPesos}
                hiltonCostoTotal={hiltonCostoTotal}
                hiltonIngresoUSD={hiltonIngresoUSD}
                cabHilton={cabHilton}
                ue481Margen={ue481Margen}
                ue481IngresoPesos={ue481IngresoPesos}
                ue481CostoTotal={ue481CostoTotal}
                ue481IngresoUSD={ue481IngresoUSD}
                cabUE481={cabUE481}
                dolarExp={dolarExp} retencionPct={retencionPct}
                // Cascada margen neto
                costoEstructuraAnual={costoEstructuraAnual}
                amortTotal={amortTotal}
                ebitda={ebitda}
                ebit={ebit}
                iibbEstimado={iibbEstimado}
                inmobiliario={inmobiliario}
                tasas={tasas}
                gananciasEstimado={gananciasEstimado}
                impuestosTotal={impuestosTotal}
                margenNeto={margenNeto}
                margenNetoReal={margenNetoReal}
                dolar={dolar}
                hectareas={hectareas}
                fmtMoney={fmtMoney}
              />

              {/* ── Panel Capital y Rotación ─────────────────────────────── */}
              {(() => {
                const tasaAlternativa = (global.tasaOportunidadUSD ?? 5) / 100;
                const fmt2 = (n) => Math.round(n).toLocaleString("es-AR");
                const pct = (n) => (n * 100).toFixed(1) + "%";

                // Capital inmovilizado por actividad
                const capitalCria = (criaDatos.vacas + (criaDatos.vaquillonas1??criaDatos.vaquillonas??0) + (criaDatos.vaquillonas2??0)) * (pVacaDescarte ?? 380) * precioNovKg;
                const diasCria = 365;
                const roiCria = capitalCria ? margenBrutoCria / capitalCria : 0;
                const roiAnualCria = roiCria; // ya es anual (ciclo 365 días)

                const pesoEntradaRec = reciaDatos.pesoEntradaRecria ?? 180;
                const diasRec = 270;
                const capitalRec = cabRec * pesoEntradaRec * precioInvKg;
                const roiAnualRec = capitalRec ? (margenBrutoRec / capitalRec) * (365 / diasRec) : 0;

                const pesoEntradaTerm = terminacionDatos.pesoPromedioKg ? terminacionDatos.pesoPromedioKg - (terminacionDatos.gdpNovilloFaena ?? 1.1) * (terminacionDatos.diasRestantes ?? 45) : 360;
                const diasTerm = terminacionDatos.diasRestantes ?? 45;
                const capitalTerm = cabTerm * pesoEntradaTerm * precioNovKg;
                const roiAnualTerm = capitalTerm ? (margenBrutoTerm / capitalTerm) * (365 / diasTerm) : 0;

                const capitalExport = (cabHilton + cabUE481) * 380 * precioNovKg;
                const diasExport = 110;
                const roiAnualExport = capitalExport ? (margenBrutoExport / capitalExport) * (365 / diasExport) : 0;

                const actividades = [
                  { label: "🐄 Cría",        capital: capitalCria,    dias: diasCria,    margen: margenBrutoCria,    roi: roiAnualCria,    color: "emerald", rotaciones: (365/diasCria).toFixed(1) },
                  { label: "🐂 Recría",      capital: capitalRec,     dias: diasRec,     margen: margenBrutoRec,     roi: roiAnualRec,     color: "blue",    rotaciones: (365/diasRec).toFixed(1) },
                  { label: "🥩 Terminación", capital: capitalTerm,    dias: diasTerm,    margen: margenBrutoTerm,    roi: roiAnualTerm,    color: "amber",   rotaciones: (365/diasTerm).toFixed(1) },
                  ...(cabHilton + cabUE481 ? [{ label: "🌎 Exportación", capital: capitalExport, dias: diasExport, margen: margenBrutoExport, roi: roiAnualExport, color: "purple", rotaciones: (365/diasExport).toFixed(1) }] : []),
                ].filter(a => a.capital > 0);

                const maxRoi = Math.max(...actividades.map(a => a.roi));

                const colorMap = {
                  emerald: { bg: "bg-emerald-50", border: "border-emerald-200", text: "text-emerald-700", bar: "bg-emerald-400" },
                  blue:    { bg: "bg-blue-50",    border: "border-blue-200",    text: "text-blue-700",    bar: "bg-blue-400" },
                  amber:   { bg: "bg-amber-50",   border: "border-amber-200",   text: "text-amber-700",   bar: "bg-amber-400" },
                  purple:  { bg: "bg-purple-50",  border: "border-purple-200",  text: "text-purple-700",  bar: "bg-purple-400" },
                };

                return (
                  <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                    <div className="h-1.5 bg-gradient-to-r from-violet-500 to-indigo-500" />
                    <div className="p-5 space-y-4">
                      <div>
                        <p className="text-xs font-black uppercase tracking-widest text-slate-600">💰 Capital inmovilizado y ROI por actividad</p>
                        <p className="text-xs text-slate-400 mt-0.5">¿En qué actividad rinde más cada peso invertido? Compara vs tasa alternativa {pct(tasaAlternativa)} USD/año</p>
                      </div>
                      <div className="space-y-3">
                        {actividades.map((act) => {
                          const c = colorMap[act.color] || colorMap.emerald;
                          const superaTasa = act.roi > tasaAlternativa;
                          const esBest = act.roi === maxRoi;
                          const barWidth = maxRoi ? Math.max(4, Math.round((act.roi / maxRoi) * 100)) : 4;
                          return (
                            <div key={act.label} className={"rounded-2xl border-2 p-4 " + c.bg + " " + c.border + (esBest ? " ring-2 ring-offset-1 ring-violet-400" : "")}>
                              <div className="flex items-start justify-between gap-2 mb-3">
                                <div>
                                  <div className="flex items-center gap-2">
                                    <span className={"text-sm font-black " + c.text}>{act.label}</span>
                                    {esBest && <span className="text-xs bg-violet-100 text-violet-700 px-2 py-0.5 rounded-full font-black">⭐ Mejor ROI</span>}
                                  </div>
                                  <p className="text-xs text-slate-500 mt-0.5">{act.rotaciones}x/año · {act.dias} días por ciclo</p>
                                </div>
                                <div className="text-right shrink-0">
                                  <p className={"font-mono font-black text-xl " + (superaTasa ? "text-emerald-700" : "text-red-600")}>{pct(act.roi)}</p>
                                  <p className="text-xs text-slate-400">ROI anual</p>
                                </div>
                              </div>
                              <div className="w-full bg-slate-200 rounded-full h-2 mb-3">
                                <div className={"h-2 rounded-full transition-all " + c.bar} style={{ width: barWidth + "%" }} />
                              </div>
                              <div className="grid grid-cols-3 gap-2 text-center">
                                <div className="bg-white rounded-xl p-2">
                                  <p className="text-xs text-slate-400">Capital</p>
                                  <p className={"font-black text-sm " + c.text}>${fmt2(Math.round(act.capital / 1000000))}M</p>
                                </div>
                                <div className="bg-white rounded-xl p-2">
                                  <p className="text-xs text-slate-400">Margen bruto</p>
                                  <p className={"font-black text-sm " + (act.margen >= 0 ? "text-emerald-700" : "text-red-600")}>${fmt2(Math.round(act.margen / 1000000))}M</p>
                                </div>
                                <div className="bg-white rounded-xl p-2">
                                  <p className="text-xs text-slate-400">vs alternativa</p>
                                  <p className={"font-black text-sm " + (superaTasa ? "text-emerald-700" : "text-red-600")}>{superaTasa ? "+" : ""}{pct(act.roi - tasaAlternativa)}</p>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      <div className="bg-violet-50 border border-violet-200 rounded-2xl p-4 space-y-2">
                        <p className="text-xs font-black text-violet-700">📊 Velocidad de rotación del capital</p>
                        <p className="text-xs text-slate-600">La rotación mide cuántas veces por año el capital "da la vuelta". Feedlot rotates 3x/año vs Cría que rota 1x/año — aunque el margen absoluto del feedlot sea menor, el ROI anual puede ser mayor.</p>
                        <div className="grid grid-cols-2 gap-2 pt-1">
                          <div className="bg-white rounded-xl p-2 text-center">
                            <p className="text-xs text-slate-400">Capital total</p>
                            <p className="font-black text-slate-800">${fmt2(Math.round(actividades.reduce((s,a) => s + a.capital, 0) / 1000000))}M</p>
                          </div>
                          <div className="bg-white rounded-xl p-2 text-center">
                            <p className="text-xs text-slate-400">ROI ponderado</p>
                            <p className={"font-black " + (actividades.reduce((s,a) => s + a.margen, 0) / Math.max(1, actividades.reduce((s,a) => s + a.capital, 0)) > tasaAlternativa ? "text-emerald-700" : "text-red-600")}>
                              {pct(actividades.reduce((s,a) => s + a.margen, 0) / Math.max(1, actividades.reduce((s,a) => s + a.capital, 0)))}
                            </p>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })()}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="bg-emerald-50 border-2 border-emerald-200 rounded-2xl p-3">
                  <div className="flex items-center justify-between mb-1">
                    <p className="text-xs font-black text-emerald-700 uppercase tracking-widest">🐄 Cría</p>
                    <button onClick={()=>{setSeccion("stock");setSubStock("cria");}}
                      className="text-xs text-emerald-600 border border-emerald-200 px-2 py-0.5 rounded-lg hover:bg-emerald-100">editar</button>
                  </div>
                  <p className="text-xs text-emerald-600">Parición: <b>{MESES_ES[paricionMes]} {paricionAnio}</b> · {meseDestete}m destete</p>
                  <p className="text-xs text-emerald-600">{totalDestete} terneros · mort. {criaDatos.pctMortandadCria??2}%</p>
                  <div className="mt-2 bg-emerald-100 rounded-xl px-3 py-1.5 flex items-center justify-between">
                    <span className="text-xs text-emerald-700 font-black">GDP ternero</span>
                    <span className="font-mono font-black text-emerald-800">{gdpTernero.toFixed(1)} kg/d</span>
                    <span className="text-xs text-emerald-600 font-semibold">{pesoDestete} kg</span>
                  </div>
                </div>
                <div className="bg-blue-50 border-2 border-blue-200 rounded-2xl p-3">
                  <div className="flex items-center justify-between mb-1">
                    <p className="text-xs font-black text-blue-700 uppercase tracking-widest">🐂 Recría</p>
                    <button onClick={()=>{setSeccion("stock");setSubStock("recria");}}
                      className="text-xs text-blue-600 border border-blue-200 px-2 py-0.5 rounded-lg hover:bg-blue-100">editar</button>
                  </div>
                  <p className="text-xs text-blue-600">Novillos: <b>{cabNovillosInv} cab</b> · Vaquillonas: <b>{cabVaquillonaDesc} cab</b></p>
                  <p className="text-xs text-blue-600">mort. {reciaDatos.pctMortandadRecria??2}%</p>
                  <div className="mt-2 bg-blue-100 rounded-xl px-3 py-1.5 flex items-center justify-between">
                    <span className="text-xs text-blue-700 font-black">GDP novillo</span>
                    <span className="font-mono font-black text-blue-800">{gdpNovilloInv.toFixed(1)} kg/d</span>
                    <span className="text-xs text-blue-600 font-semibold">{pesoNovilloInvAlCierre} kg</span>
                  </div>
                </div>
                <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-3">
                  <div className="flex items-center justify-between mb-1">
                    <p className="text-xs font-black text-amber-700 uppercase tracking-widest">🏭 Feedlot</p>
                    <button onClick={()=>{setSeccion("stock");setSubStock("terminacion");}}
                      className="text-xs text-amber-600 border border-amber-200 px-2 py-0.5 rounded-lg hover:bg-amber-100">editar</button>
                  </div>
                  <p className="text-xs text-amber-600">Campo: <b>{terminacionDatos.novillosCampo}</b> · Feedlot: <b>{terminacionDatos.novillosFeedlot} cab</b></p>
                  <p className="text-xs text-amber-600">mort. {terminacionDatos.pctMortandadFeedlot??2}%</p>
                  <div className="mt-2 bg-amber-100 rounded-xl px-3 py-1.5 flex items-center justify-between">
                    <span className="text-xs text-amber-700 font-black">GDP feedlot</span>
                    <span className="font-mono font-black text-amber-800">{gdpNovilloFaena.toFixed(1)} kg/d</span>
                    <span className="text-xs text-amber-600 font-semibold">{pesoNovilloFaenaAlCierre} kg</span>
                  </div>
                </div>
              </div>
  
              {/* Hectáreas + GDP */}
              <div className="bg-white rounded-3xl p-5 border border-[#E6EBE5]">
                <p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-4">⚙️ Configuración rendimiento</p>
                <EditField label="Hectáreas del campo" value={hectareas} onChange={setHectareas} step={50} suffix=" ha" minVal={1} />
              </div>
  
              {/* ── KPIs ── */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {[
                  { label:"kg/ha año actual",  val:kgHaAct,               color:"text-emerald-700", bg:"bg-emerald-50 border-emerald-200", icon:"📦" },
                  { label:"kg/ha proyectado",  val:kgHaProx,              color:tendencia==="sube"?"text-blue-700":tendencia==="baja"?"text-red-600":"text-slate-600", bg:tendencia==="sube"?"bg-blue-50 border-blue-200":tendencia==="baja"?"bg-red-50 border-red-200":"bg-slate-50 border-slate-100", icon:tendencia==="sube"?"📈":tendencia==="baja"?"📉":"➡️" },
                  { label:"kg totales año",    val:fmt(kgTotalAct)+" kg", color:"text-slate-800",   bg:"bg-white border-slate-100", icon:"🥩" },
                  { label:"Hectáreas campo",   val:fmt(hectareas)+" ha",  color:"text-amber-700",   bg:"bg-amber-50 border-amber-200", icon:"🌾" },
                ].map((k,i)=>(
                  <div key={i} className={`kpi-pop border-2 ${k.bg} rounded-2xl p-4 space-y-1 card-hover`}>
                    <span className="text-base">{k.icon}</span>
                    <p className="text-xs font-bold uppercase tracking-wider text-slate-400">{k.label}</p>
                    <p className={`font-mono font-black text-2xl ${k.color}`}>{k.val}</p>
                  </div>
                ))}
              </div>

              {/* ── Rendimiento total campo (propio + pastaje) ── */}
              {(kgPastajeDevengadoAnio > 0) && (() => {
                // Kg producidos por animales de pastaje = GDP real por categoría × días en campo
                // Vacas y toros: GDP ≈ 0 (mantienen peso, no producen kg netos)
                // Terneros/terneras: GDP ≈ 0.7 kg/día (crecimiento destete → recría)
                // Use kgPastajeProducidos calculated in MiCampo scope (from stored gdpEstimado per tropa)
                const kgHaPastajeReal = kgHaPastajeDeveng; // kg devengados del año / ha
                const kgHaTotal = kgHaAct + kgHaPastajeReal;

                // Detail by tropa
                const tropasPastaje = (campoPastaje?.tropas ?? []).filter(t => tropaGanaPeso(t));
                const hoyNow = new Date();

                return (
                  <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                    <div className="h-1.5 bg-gradient-to-r from-teal-400 to-emerald-500" />
                    <div className="p-5 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-teal-700">🌾 Rendimiento total del campo — propio + pastaje</p>
                      <div className="space-y-3">
                        {/* Hacienda propia */}
                        <div className="flex items-center justify-between py-2 border-b border-slate-100">
                          <div>
                            <p className="text-sm font-black text-slate-700">🐄 Hacienda propia</p>
                            <p className="text-xs text-slate-400">Terneros + novillos propios · {hectareas} ha</p>
                          </div>
                          <div className="text-right">
                            <p className="font-mono font-black text-xl text-emerald-700">{kgHaAct} kg/ha</p>
                            <p className="text-xs text-slate-400">indicador comparable</p>
                          </div>
                        </div>
                        {/* Pastaje — kg devengados del año (todas las categorías) */}
                        {kgHaPastajeReal > 0 && (
                          <div className="py-2 border-b border-slate-100 space-y-2">
                            <div className="flex items-center justify-between">
                              <div>
                                <p className="text-sm font-black text-slate-700">🤝 Pastaje (terceros)</p>
                                <p className="text-xs text-slate-400">kg novillo devengados en el año · cobrados + por cobrar</p>
                              </div>
                              <div className="text-right">
                                <p className="font-mono font-black text-xl text-teal-700">+{kgHaPastajeReal} kg/ha</p>
                                <p className="text-xs text-slate-400">{kgPastajeDevengadoAnio.toLocaleString("es-AR")} kg totales</p>
                              </div>
                            </div>
                          </div>
                        )}
                        {/* Total */}
                        <div className="flex items-center justify-between pt-2">
                          <div>
                            <p className="text-sm font-black text-slate-800">Total campo</p>
                            <p className="text-xs text-slate-400">Producción propia + pastaje de terceros</p>
                          </div>
                          <p className="font-mono font-black text-3xl text-emerald-700">{kgHaTotal} kg/ha</p>
                        </div>
                      </div>
                      <div className="bg-teal-50 border border-teal-200 rounded-xl p-3 text-xs text-teal-700">
                        <p className="font-black mb-1">💡 ¿Qué suma el pastaje?</p>
                        <p>Los kg novillo que fuiste devengando durante el año — lo ya cobrado más lo que falta cobrar — de todas las tropas, incluidas las que ya cerraste. Es lo que tu campo produjo en pastaje, convertido a kg de novillo.</p>
                      </div>
                    </div>
                  </div>
                );
              })()}
  
              {/* ── Gráfico ── */}
              <div className="bg-white rounded-3xl p-5 border border-[#E6EBE5]">
                <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
                  <p className="text-xs font-black uppercase tracking-widest text-slate-600">📊 Evolución kg/ha</p>
                  <div className="flex gap-4 text-xs text-slate-400">
                    <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-emerald-500 inline-block"></span>Real</span>
                    <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-blue-400 opacity-75 inline-block"></span>Proyectado</span>
                  </div>
                </div>
                {(() => {
                  const data    = historialKgHa;
                  const maxVal  = Math.max(...data.map(d=>d.kgHa), 1);
                  const W=580; const H=200; const PL=44; const PT=16; const PB=36;
                  const cH=H-PT-PB; const slots=Math.max(data.length,1);
                  const sW=(W-PL)/slots; const bW=Math.min(52,sW-16);
                  const cx=i=>PL+sW*i+sW/2;
                  const cy=v=>PT+cH-Math.max(4,(v/maxVal)*cH);
                  return (
                    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" style={{overflow:"visible"}}>
                      {[0,25,50,75,100].map(p=>{
                        const y=PT+cH-(p/100)*cH; const v=Math.round(maxVal*p/100);
                        return <g key={p}><line x1={PL} x2={W} y1={y} y2={y} stroke="#f1f5f9" strokeWidth="1"/><text x={PL-6} y={y+4} textAnchor="end" fontSize="9" fill="#94a3b8">{v}</text></g>;
                      })}
                      {data.map((d,i)=>(
                        <g key={i}>
                          <rect x={cx(i)-bW/2} y={cy(d.kgHa)} width={bW} height={Math.max(4,(d.kgHa/maxVal)*cH)} rx="5"
                            fill={d.tipo==="proyectado"?"#60a5fa":"#10b981"} opacity={d.tipo==="proyectado"?0.7:1}/>
                          <text x={cx(i)} y={cy(d.kgHa)-5} textAnchor="middle" fontSize="10" fontWeight="700" fill={d.tipo==="proyectado"?"#3b82f6":"#059669"}>{d.kgHa}</text>
                          <text x={cx(i)} y={H-6} textAnchor="middle" fontSize="9" fill="#64748b">{d.ano}</text>
                        </g>
                      ))}
                      {data.length>1&&<polyline points={data.map((d,i)=>`${cx(i)},${cy(d.kgHa)}`).join(" ")} fill="none" stroke="#f59e0b" strokeWidth="2" strokeDasharray="5,3"/>}
                      {data.map((d,i)=><circle key={i} cx={cx(i)} cy={cy(d.kgHa)} r="4" fill="#f59e0b" stroke="white" strokeWidth="1.5"/>)}
                    </svg>
                  );
                })()}
              </div>
  
              {/* ── Tabla resumen año actual ── */}
              <div className="bg-white rounded-3xl overflow-hidden border border-[#E6EBE5]">
                <div className="h-1.5 bg-gradient-to-r from-emerald-400 to-teal-400"/>
                <div className="p-5 space-y-4">
                  <p className="text-xs font-black uppercase tracking-widest text-slate-600">Tabla — año actual</p>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm border-collapse">
                      <thead><tr className="border-b-2 border-slate-100">
                        {["Categoría","Cab","Peso venta","kg totales","kg/ha"].map(h=>(
                          <th key={h} className={`py-2 text-xs font-black uppercase tracking-wider text-slate-400 ${h==="Categoría"?"text-left pr-4":"text-right pr-2"}`}>{h}</th>
                        ))}
                      </tr></thead>
                      <tbody>
                        {[
                          { cat:"Vacas descarte",     cab:cabVacasDescarte,  kg:kgVacasDescarte,  peso:pVacaDescarte,    color:"text-rose-700"   },
                          { cat:"Terneros invernada", cab:cabTernerosInv,    kg:kgTernerosInv,    peso:pTerneroInvernada,color:"text-sky-700"    },
                          { cat:"Novillos invernada", cab:cabNovillosInv,    kg:kgNovillosInv,    peso:pNovilloInvernada,color:"text-violet-700" },
                          { cat:"Novillos faena",     cab:cabNovillosFaena,  kg:kgNovillosFaena,  peso:pNovilloFaena,    color:"text-amber-700" },
                          { cat:"Vaquillonas desc.",  cab:cabVaquillonaDesc, kg:kgVaquillonaDesc, peso:pVaquillonaDesc,  color:"text-pink-700"  },
                        ].map((r,i)=>(
                          <tr key={i} className="border-b border-slate-50 hover:bg-slate-50">
                            <td className={`py-2.5 pr-4 font-semibold ${r.color}`}>{r.cat}</td>
                            <td className="text-right py-2.5 pr-2 font-mono font-bold text-slate-700">{fmt(r.cab)}</td>
                            <td className="text-right py-2.5 pr-2 font-mono text-slate-500">{fmt(r.peso)} kg</td>
                            <td className="text-right py-2.5 pr-2 font-mono font-bold text-slate-700">{fmt(r.kg)} kg</td>
                            <td className="text-right py-2.5 font-mono font-bold text-emerald-700">{hectareas>0?fmt(Math.round(r.kg/hectareas)):"-"}</td>
                          </tr>
                        ))}
                        {kgCompradosRecria > 0 && (
                          <tr className="border-b border-slate-50">
                            <td className="py-2.5 pr-4 font-semibold text-amber-700">− Comprados (recría)</td>
                            <td className="text-right py-2.5 pr-2 font-mono text-slate-500">{fmt(cabCompradasRecria)}</td>
                            <td className="text-right py-2.5 pr-2 font-mono text-slate-500">{fmt(pesoEntradaRecria)} kg</td>
                            <td className="text-right py-2.5 pr-2 font-mono font-bold text-amber-700">−{fmt(kgCompradosRecria)}</td>
                            <td className="text-right py-2.5 font-mono text-amber-600">{hectareas>0?"−"+fmt(Math.round(kgCompradosRecria/hectareas)):"-"}</td>
                          </tr>
                        )}
                        <tr className="border-t-2 border-emerald-200 bg-emerald-50">
                          <td className="py-3 pr-4 font-black text-emerald-800">TOTAL AÑO ACTUAL</td>
                          <td className="text-right py-3 pr-2 font-black text-emerald-800 font-mono">{fmt(cabVacasDescarte+cabTernerosInv+cabNovillosInv+cabNovillosFaena+cabVaquillonaDesc)}</td>
                          <td className="text-right py-3 pr-2 text-slate-400">—</td>
                          <td className="text-right py-3 pr-2 font-black text-emerald-800 font-mono">{fmt(kgTotalAct)} kg</td>
                          <td className="text-right py-3 font-black text-emerald-800 font-mono text-lg">{kgHaAct}</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
  
                  {/* Proyección */}
                  <div className="border-t-2 border-slate-100 pt-4">
                    <p className="text-xs font-black uppercase tracking-widest text-blue-700 mb-3">Proyección año siguiente</p>
                    <table className="w-full text-sm border-collapse">
                      <tbody>
                        {[
                          { cat:"Vacas descarte",    cab:vacasDescarteProx,  kg:kgVacasDescProx,    color:"text-rose-600"  },
                          { cat:"Terneros invernada",cab:ternerosInvProx,    kg:kgTernerosInvProx,  color:"text-sky-600"   },
                          { cat:"Novillos faena",    cab:novillosFaenaProx,  kg:kgNovillosFaenaProx,color:"text-amber-600" },
                          { cat:"Vaquillonas desc.", cab:vaquillonaDescProx, kg:kgVaqDescProx,      color:"text-pink-600"  },
                        ].map((r,i)=>(
                          <tr key={i} className="border-b border-slate-50 hover:bg-blue-50">
                            <td className={`py-2.5 pr-4 font-semibold ${r.color}`}>{r.cat}</td>
                            <td className="text-right py-2.5 pr-2 font-mono text-slate-600">{fmt(r.cab)} cab</td>
                            <td className="text-right py-2.5 pr-2 font-mono font-bold text-slate-700">{fmt(r.kg)} kg</td>
                            <td className={`text-right py-2.5 font-mono text-blue-700`}>{hectareas>0?fmt(Math.round(r.kg/hectareas)):"-"} kg/ha</td>
                          </tr>
                        ))}
                        <tr className="border-t-2 border-blue-200 bg-blue-50">
                          <td className="py-3 pr-4 font-black text-blue-800">TOTAL PROYECTADO</td>
                          <td className="text-right py-3 pr-2 font-black text-blue-800 font-mono">{fmt(vacasDescarteProx+ternerosInvProx+novillosFaenaProx+vaquillonaDescProx)} cab</td>
                          <td className="text-right py-3 pr-2 font-black text-blue-800 font-mono">{fmt(kgTotalProx)} kg</td>
                          <td className={`text-right py-3 font-black font-mono text-lg ${tendencia==="sube"?"text-blue-700":tendencia==="baja"?"text-red-600":"text-slate-600"}`}>
                            {kgHaProx} {tendencia==="sube"?"↑":tendencia==="baja"?"↓":"→"}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
  
                  {/* Alertas */}
                  {tendencia==="baja"&&<div className="flex items-start gap-2 bg-orange-50 border border-orange-200 rounded-2xl p-3"><span>📉</span><p className="text-xs text-orange-700 font-semibold">La proyección baja de {kgHaAct} a {kgHaProx} kg/ha. Considerá agregar más madres o comprar terneros.</p></div>}
                  {tendencia==="sube"&&<div className="flex items-start gap-2 bg-emerald-50 border border-emerald-200 rounded-2xl p-3"><span>📈</span><p className="text-xs text-emerald-700 font-semibold">Buen ritmo — la proyección mejora de {kgHaAct} a {kgHaProx} kg/ha.</p></div>}
  
                  {/* Tabla mensual acumulación */}
                  {/* ── Parición escalonada oct-dic ── */}
                  <div className="border-t-2 border-slate-100 pt-4 space-y-4">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <p className="text-xs font-black uppercase tracking-widest text-slate-600">🐄 Kg acumulados por lote de parición</p>
                      <div className="flex items-center gap-2 text-xs text-slate-400">
                        <span className="w-3 h-3 rounded-sm bg-sky-400 inline-block"></span>En gestación/cría
                        <span className="w-3 h-3 rounded-sm bg-emerald-400 inline-block ml-2"></span>Destete
                        <span className="w-3 h-3 rounded-sm bg-amber-400 inline-block ml-2"></span>Post-destete
                      </div>
                    </div>
  
                    {/* 3 lotes */}
                    {lotesPacion.map((lote, li) => (
                      <div key={li} className="bg-slate-50 border border-slate-200 rounded-2xl overflow-hidden">
                        <div className="flex items-center justify-between px-4 py-2.5 bg-white border-b border-slate-100">
                          <div className="flex items-center gap-2">
                            <span className={`w-2.5 h-2.5 rounded-full ${li===0?"bg-sky-500":li===1?"bg-indigo-500":"bg-violet-500"}`}></span>
                            <span className="text-xs font-black text-slate-700">
                              Lote {li+1} — {MESES_ES[lote.mes]} {lote.anio}
                            </span>
                            <span className="text-xs text-slate-400">({lote.cabLote} cab)</span>
                          </div>
                          <div className="flex items-center gap-3 text-xs">
                            <span className="text-slate-500">Al destete: <b className="text-emerald-700">{lote.kgAlDestete} kg/cab</b></span>
                            <span className="text-slate-500">Al cierre: <b className="text-blue-700">{lote.kgAlCierre} kg/cab</b></span>
                          </div>
                        </div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs border-collapse">
                            <thead><tr className="border-b border-slate-200">
                              <th className="text-left py-1.5 px-3 font-black uppercase tracking-wider text-slate-400">Mes</th>
                              <th className="text-right py-1.5 px-2 font-black uppercase tracking-wider text-slate-400">Días</th>
                              <th className="text-right py-1.5 px-2 font-black uppercase tracking-wider text-sky-600">kg/cab</th>
                              <th className="text-right py-1.5 px-3 font-black uppercase tracking-wider text-emerald-600">kg lote</th>
                            </tr></thead>
                            <tbody>
                              {lote.acumMensual.map((r,i)=>(
                                <tr key={i} className={`border-b border-slate-100 ${r.esMesDestete?"bg-emerald-50 font-bold":"hover:bg-white"}`}>
                                  <td className={`py-1.5 px-3 font-semibold ${r.esMesDestete?"text-emerald-700":"text-slate-600"}`}>
                                    {r.mes} {r.esMesDestete?"← destete":""}
                                  </td>
                                  <td className="text-right py-1.5 px-2 font-mono text-slate-500">{r.diasAcum}d</td>
                                  <td className={`text-right py-1.5 px-2 font-mono font-bold ${r.esMesDestete?"text-emerald-700":"text-sky-700"}`}>{r.kgPorCab} kg</td>
                                  <td className={`text-right py-1.5 px-3 font-mono font-bold ${r.esMesDestete?"text-emerald-800":"text-slate-700"}`}>{fmt(r.kgTotales)} kg</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    ))}
  
                    {/* Resumen 3 lotes + botón pasar a recría */}
                    <div className="bg-emerald-50 border-2 border-emerald-200 rounded-2xl p-4 space-y-3">
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                        <div><p className="text-xs text-emerald-600">Total terneros</p><p className="font-black text-emerald-900 text-xl">{ternNacidosVivos}</p></div>
                        <div><p className="text-xs text-emerald-600">Kg al destete</p><p className="font-black text-emerald-900 text-xl">{fmt(kgTernerosAlDestete)}</p></div>
                        <div><p className="text-xs text-blue-600">Kg al cierre</p><p className="font-black text-blue-800 text-xl">{fmt(kgTernerosAlCierre)}</p></div>
                        <div><p className="text-xs text-emerald-600">kg/ha terneros</p><p className="font-black text-emerald-900 text-xl">{hectareas>0?Math.round(kgTernerosAlCierre/hectareas):"-"}</p></div>
                      </div>
                      <button onClick={()=>{setSeccion("stock");setSubStock("cria");}}
                        className="w-full flex items-center justify-center gap-2 bg-slate-700 hover:bg-slate-800 text-white font-black text-sm px-5 py-3 rounded-2xl shadow-md transition-all active:scale-95">
                        → Ir a Cría para destetar
                      </button>
                    </div>
  
                    {/* Tabla comparativa kg/cab por mes */}
                    {tablaAcumulacion.length > 0 && (
                      <div>
                        <p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-2">Comparativo por categoría — kg/cab/mes</p>
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs border-collapse">
                            <thead><tr className="border-b border-slate-200">
                              <th className="text-left py-1.5 pr-3 font-black uppercase tracking-wider text-slate-400">Mes</th>
                              <th className="text-right py-1.5 pr-3 font-black uppercase tracking-wider text-sky-500">Ternero</th>
                              <th className="text-right py-1.5 pr-3 font-black uppercase tracking-wider text-violet-500">Nov. inv.</th>
                              <th className="text-right py-1.5 font-black uppercase tracking-wider text-amber-500">Nov. faena</th>
                            </tr></thead>
                            <tbody>
                              {tablaAcumulacion.map((r,i)=>(
                                <tr key={i} className={`border-b border-slate-50 ${r.esMesDestete?"bg-emerald-50":""}`}>
                                  <td className={`py-1.5 pr-3 font-semibold ${r.esMesDestete?"text-emerald-700":"text-slate-600"}`}>{r.mes}{r.esMesDestete?" ← destete":""}</td>
                                  <td className="text-right py-1.5 pr-3 font-mono font-bold text-sky-700">{r.kgTernero} kg</td>
                                  <td className="text-right py-1.5 pr-3 font-mono font-bold text-violet-700">{r.kgNovilloInv} kg</td>
                                  <td className="text-right py-1.5 font-mono font-bold text-amber-700">{r.kgNovFaena} kg</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
  

              {/* Flujo de caja mensual */}
              {(() => {
                const MESES_CORTO = ["Jul","Ago","Sep","Oct","Nov","Dic","Ene","Feb","Mar","Abr","May","Jun"];
                const mesDesteteFC = ((paricionMes + Math.round(criaDatos.mesesDestete ?? 6) - 7 + 12) % 12);
                const costoMes = totalCostosMes;
                const precioNovFC = global.precioNovilloInmag ?? 1800;
                const flujo = MESES_CORTO.map((mes, i) => {
                  let ingreso = 0;
                  if (i === mesDesteteFC) ingreso += Math.round(totalDestete ?? 0) * 165 * precioNovFC;
                  if (i === 7) ingreso += (reciaDatos.novillos ?? 0) * 320 * precioNovFC;
                  if (i === 10) ingreso += ((terminacionDatos.novillosCampo ?? 0) + (terminacionDatos.novillosFeedlot ?? 0)) * (terminacionDatos.pesoPromedioKg ?? 420) * precioNovFC;
                  if (i === 9) ingreso += Math.round((criaDatos.vacias ?? 0) * 0.65 * (criaDatos.pesoVacaDescarte ?? 380) * precioNovFC);
                  return { mes, ingreso, egreso: costoMes, saldo: ingreso - costoMes };
                });
                const maxVal = Math.max(...flujo.map(f => Math.max(f.ingreso, f.egreso)), 1);
                const saldoAcum = flujo.reduce((acc, f) => { acc.push({ ...f, acum: (acc.length > 0 ? acc[acc.length-1].acum : 0) + f.saldo }); return acc; }, []);
                const mesesNeg = flujo.filter(f => f.saldo < 0).length;
                const peorAcum = Math.min(...saldoAcum.map(f => f.acum));
                return (
                  <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                    <div className="h-1.5 bg-gradient-to-r from-sky-400 to-blue-500" />
                    <div className="p-5 space-y-4">
                      <div className="flex items-center justify-between">
                        <p className="text-xs font-black uppercase tracking-widest text-sky-700">📅 Flujo de caja mensual</p>
                        <span className={`text-xs font-black px-2.5 py-1 rounded-full border ${mesesNeg > 0 ? "bg-red-50 border-red-200 text-red-700" : "bg-emerald-50 border-emerald-200 text-emerald-700"}`}>
                          {mesesNeg} mes{mesesNeg !== 1 ? "es" : ""} con saldo negativo
                        </span>
                      </div>
                      <div className="flex items-end gap-1" style={{height:"100px"}}>
                        {flujo.map((f, i) => {
                          const hIng = (f.ingreso / maxVal) * 100;
                          const hEgr = (f.egreso  / maxVal) * 100;
                          const pos  = f.saldo >= 0;
                          return (
                            <div key={i} className="flex-1 flex flex-col items-center gap-0.5 h-full justify-end relative group">
                              <div className="w-full flex flex-col justify-end" style={{height:"84px"}}>
                                {f.ingreso > 0 && <div className="w-full rounded-t-sm bg-emerald-400" style={{height: hIng+"%"}} />}
                                <div className="w-full rounded-t-sm bg-red-300" style={{height: hEgr+"%"}} />
                              </div>
                              <span className={`text-[8px] font-bold ${pos?"text-emerald-700":"text-red-600"}`}>{f.mes}</span>
                              <div className="absolute bottom-full mb-1 hidden group-hover:flex flex-col bg-slate-800 text-white text-xs rounded-lg p-2 whitespace-nowrap z-10 shadow-xl">
                                <p className="font-black">{f.mes}</p>
                                {f.ingreso > 0 && <p className="text-emerald-400">+{fmtMoney(f.ingreso)}</p>}
                                <p className="text-red-300">−{fmtMoney(f.egreso)}</p>
                                <p className={pos?"text-emerald-300":"text-red-400"}>Saldo: {fmtMoney(f.saldo)}</p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      <div className="flex gap-4 text-xs text-slate-500">
                        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-emerald-400 inline-block"/>Ingresos</span>
                        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded bg-red-300 inline-block"/>Egresos fijos</span>
                      </div>
                      {mesesNeg > 0 && peorAcum < 0 && (
                        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800">
                          <p className="font-black mb-1">⚠ Pico de necesidad financiera: {fmtMoney(Math.abs(peorAcum))}</p>
                          <p>Los meses con déficit son: {flujo.filter(f=>f.saldo<0).map(f=>f.mes).join(", ")}. Planificá financiamiento o ventas anticipadas para cubrirlos.</p>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Proyeccion de stock 3 anos */}
              {(() => {
                let vac = criaDatos.vacas||0, vaq = (criaDatos.vaquillonas1??criaDatos.vaquillonas??0);
                const proyeccion = [1,2,3].map(n => {
                  const madres = vac + vaq;
                  const preniadas = Math.round(madres * criaDatos.pctPreniez / 100);
                  const nacidos  = Math.round(preniadas * (1 - criaDatos.pctMortandadCria / 100));
                  const destete  = Math.round(nacidos * criaDatos.pctDestete / 100);
                  const machos   = Math.round(destete * criaDatos.pctMachos / 100);
                  const hembras  = destete - machos;
                  const repos    = Math.round(hembras * criaDatos.pctReposicion / 100);
                  const mortVac  = Math.round(vac * criaDatos.pctMortandadCria / 100);
                  const vacias   = Math.round(madres * (100 - criaDatos.pctPreniez) / 100);
                  const newVac   = Math.max(0, vac - vacias - mortVac + vaq);
                  const newVaq   = repos;
                  const evTot    = newVac*1.0 + newVaq*0.85 + criaDatos.toros*1.3 + destete*0.55 + machos*0.95;
                  const evHa     = hectareas > 0 ? Math.round(evTot/hectareas*100)/100 : 0;
                  const [a1,a2]  = anoGanadero.split("/").map(Number);
                  vac = newVac; vaq = newVaq;
                  return { n, ano: `${a1+n}/${a2+n}`, vacas: newVac, vaquillonas: newVaq, destete, machos, evHa };
                });
                const diff3 = proyeccion[2].vacas - criaDatos.vacas;
                return (
                  <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                    <div className="h-1.5 bg-gradient-to-r from-violet-400 to-purple-500" />
                    <div className="p-5 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-violet-700">🔭 Proyección de stock — 3 años</p>
                      <div className="overflow-x-auto">
                        <table className="w-full text-sm border-collapse">
                          <thead>
                            <tr className="border-b-2 border-slate-100">
                              {["Año","Vacas","Vaquillonas","Terneros dest.","Novillos","EV/ha"].map(h => (
                                <th key={h} className={`py-2 text-xs font-black uppercase tracking-wider text-slate-400 ${h==="Año"?"text-left pr-3":"text-right pr-2"}`}>{h}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            <tr className="border-b border-slate-100 bg-slate-50">
                              <td className="py-2 pr-3 font-black text-slate-500 text-xs">{anoGanadero} <span className="text-slate-400 font-normal">actual</span></td>
                              <td className="text-right py-2 pr-2 font-mono font-bold text-slate-700">{criaDatos.vacas}</td>
                              <td className="text-right py-2 pr-2 font-mono text-slate-600">{criaDatos.vaquillonas1??criaDatos.vaquillonas??0}</td>
                              <td className="text-right py-2 pr-2 font-mono text-sky-700">{totalTernerosAlPie}</td>
                              <td className="text-right py-2 pr-2 font-mono text-violet-700">{reciaDatos.novillos}</td>
                              <td className="text-right py-2 font-mono font-bold text-emerald-700">{evPorHa.toFixed(2)}</td>
                            </tr>
                            {proyeccion.map((p, i) => {
                              const d = p.vacas - criaDatos.vacas;
                              return (
                                <tr key={i} className="border-b border-slate-50 hover:bg-slate-50">
                                  <td className="py-2 pr-3 font-semibold text-violet-700 text-xs">{p.ano}</td>
                                  <td className="text-right py-2 pr-2 font-mono font-bold text-slate-700">
                                    {p.vacas} <span className={`text-xs ${d>=0?"text-emerald-600":"text-red-500"}`}>{d>=0?"+":""}{d}</span>
                                  </td>
                                  <td className="text-right py-2 pr-2 font-mono text-slate-600">{p.vaquillonas}</td>
                                  <td className="text-right py-2 pr-2 font-mono text-sky-700">{p.destete}</td>
                                  <td className="text-right py-2 pr-2 font-mono text-violet-700">{p.machos}</td>
                                  <td className={`text-right py-2 font-mono font-bold ${p.evHa<0.7?"text-sky-600":p.evHa<1.1?"text-emerald-700":p.evHa<1.4?"text-amber-600":"text-red-600"}`}>{p.evHa}</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      {diff3 < -criaDatos.vacas * 0.1 && (
                        <div className="bg-red-50 border border-red-200 rounded-xl p-3 text-xs text-red-800">
                          <p className="font-black">⚠ Rodeo en contracción</p>
                          <p>A 3 años el rodeo baja un {Math.round((1-proyeccion[2].vacas/criaDatos.vacas)*100)}%. Revisá % preñez ({criaDatos.pctPreniez}%) y reposición ({criaDatos.pctReposicion}%).</p>
                        </div>
                      )}
                      {diff3 > criaDatos.vacas * 0.1 && (
                        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800">
                          <p className="font-black">📈 Rodeo en expansión</p>
                          <p>A 3 años crece un {Math.round((proyeccion[2].vacas/criaDatos.vacas-1)*100)}%. Verificá que EV/ha={proyeccion[2].evHa} no supere la receptividad del campo.</p>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* ── Punto de equilibrio por actividad ───────────────────── */}
              {(() => {
                const fmt2 = (n) => Math.round(n).toLocaleString("es-AR");
                const pctFmt = (n) => (n * 100).toFixed(1) + "%";
                const peqCria = cabDestetados ? Math.ceil(sanidadCria / (cabDestetados * pesoDestete2)) : 0;
                const peqCriaPct = precioInvKg ? peqCria / precioInvKg : 0;
                const peqRec = cabRecriaSale && pesoRecria ? Math.ceil((costoReposicionTotal + sanidadRec) / (cabRecriaSale * pesoRecria)) : 0;
                const peqRecPct = precioNovInvKg ? peqRec / precioNovInvKg : 0;
                const costoTermTotal = costoFeedlotAnual + sanidadTerm;
                const peqTerm = cabTermSale && pesoTerm ? Math.ceil(costoTermTotal / (cabTermSale * pesoTerm)) : 0;
                const peqTermPct = precioNovKg ? peqTerm / precioNovKg : 0;
                const hiltonCabKgRes = cabHilton * hiltonKgRes;
                const peqHiltonUSD = hiltonCabKgRes ? Math.ceil((hiltonCostoTotal / dolarExp / (hiltonCabKgRes / 1000)) / (1 - retencion)) : 0;
                const peqHiltonPct = terminacionDatos.hiltonPrecioUSDton ? peqHiltonUSD / terminacionDatos.hiltonPrecioUSDton : 0;
                const ue481CabKgRes = cabUE481 * ue481KgRes;
                const peqUE481USD = ue481CabKgRes ? Math.ceil((ue481CostoTotal / dolarExp / (ue481CabKgRes / 1000)) / (1 - retencion)) : 0;
                const peqUE481Pct = terminacionDatos.ue481PrecioUSDton ? peqUE481USD / terminacionDatos.ue481PrecioUSDton : 0;
                const colorMap = {
                  emerald: { bg: "bg-emerald-50", border: "border-emerald-200", text: "text-emerald-700", ok: "bg-emerald-100" },
                  blue:    { bg: "bg-blue-50",    border: "border-blue-200",    text: "text-blue-700",    ok: "bg-blue-100"    },
                  amber:   { bg: "bg-amber-50",   border: "border-amber-200",   text: "text-amber-700",   ok: "bg-amber-100"   },
                  purple:  { bg: "bg-purple-50",  border: "border-purple-200",  text: "text-purple-700",  ok: "bg-purple-100"  },
                  indigo:  { bg: "bg-indigo-50",  border: "border-indigo-200",  text: "text-indigo-700",  ok: "bg-indigo-100"  },
                };
                const items = [
                  { label: "Cria",        emoji: "🐄", sub: "Precio min. ternero destete",  valor: "$" + fmt2(peqCria) + "/kg",        comp: "Actual: $" + fmt2(precioInvKg) + "/kg",  pct: peqCriaPct,   color: "emerald", activo: cabDestetados > 0 },
                  { label: "Recria",      emoji: "🐂", sub: "Precio min. novillo invernada", valor: "$" + fmt2(peqRec) + "/kg",         comp: "Actual: $" + fmt2(precioNovInvKg) + "/kg",  pct: peqRecPct,    color: "blue",    activo: cabRecriaSale > 0 },
                  { label: "Terminacion", emoji: "🥩", sub: "Precio min. novillo gordo",     valor: "$" + fmt2(peqTerm) + "/kg",        comp: "Actual: $" + fmt2(precioNovKg) + "/kg",  pct: peqTermPct,   color: "amber",   activo: cabTermSale > 0 },
                  ...(cabHilton ? [{ label: "Hilton",  emoji: "🌎", sub: "Precio min. USD/ton res", valor: "U$S " + fmt2(peqHiltonUSD) + "/ton", comp: "Actual: U$S " + fmt2(terminacionDatos.hiltonPrecioUSDton ?? 0) + "/ton", pct: peqHiltonPct, color: "purple", activo: true }] : []),
                  ...(cabUE481 ? [{ label: "UE 481", emoji: "🏭", sub: "Precio min. USD/ton res",   valor: "U$S " + fmt2(peqUE481USD) + "/ton",  comp: "Actual: U$S " + fmt2(terminacionDatos.ue481PrecioUSDton ?? 0) + "/ton",  pct: peqUE481Pct,  color: "indigo", activo: true }] : []),
                ].filter(i => i.activo);
                return (
                  <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                    <div className="h-1.5 bg-gradient-to-r from-orange-400 to-red-500" />
                    <div className="p-5 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-slate-600">Punto de equilibrio por actividad</p>
                      <p className="text-xs text-slate-400">Precio minimo para que cada actividad cubra sus costos directos</p>
                      <div className="space-y-3">
                        {items.map((item) => {
                          const c = colorMap[item.color] || colorMap.emerald;
                          const ok = item.pct < 1;
                          return (
                            <div key={item.label} className={"rounded-2xl border-2 p-4 " + c.bg + " " + c.border}>
                              <div className="flex items-center justify-between gap-2 mb-2">
                                <div>
                                  <p className={"text-sm font-black " + c.text}>{item.emoji} {item.label}</p>
                                  <p className="text-xs text-slate-500">{item.sub}</p>
                                </div>
                                <div className="text-right">
                                  <p className="font-mono font-black text-slate-800">{item.valor}</p>
                                  <p className="text-xs text-slate-400">{item.comp}</p>
                                </div>
                              </div>
                              <div className={"rounded-xl px-3 py-2 " + (ok ? c.ok : "bg-red-100")}>
                                <span className={"text-xs font-black " + (ok ? c.text : "text-red-700")}>
                                  {ok ? "Precio actual cubre " + pctFmt(1 - item.pct) + " mas del minimo" : "Precio actual esta " + pctFmt(item.pct - 1) + " por debajo del minimo"}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* ── Sensibilidad exportacion ─────────────────────────────── */}
              {(cabHilton > 0 || cabUE481 > 0) && (() => {
                const fmtM = (n) => (n >= 0 ? "+" : "") + "$" + Math.round(n / 1000000) + "M";
                const varPrecios = [-0.20, -0.10, -0.05, 0, 0.05, 0.10, 0.20];
                const varDolar   = [-0.15, -0.10, 0, 0.10, 0.15];
                const precioBaseH = terminacionDatos.hiltonPrecioUSDton ?? 8000;
                const precioBaseU = terminacionDatos.ue481PrecioUSDton ?? 7000;
                function margenExp(pricePct, dolarPct) {
                  const dol = dolarExp * (1 + dolarPct);
                  const pH  = precioBaseH * (1 + pricePct);
                  const pU  = precioBaseU * (1 + pricePct);
                  const mH  = cabHilton * hiltonKgRes * (pH / 1000) * (1 - retencion) * dol - hiltonCostoTotal;
                  const mU  = cabUE481  * ue481KgRes  * (pU / 1000) * (1 - retencion) * dol - ue481CostoTotal;
                  return mH + mU;
                }
                const cellCls = (m) => m > 50000000 ? "bg-emerald-200 text-emerald-900 font-black" : m > 0 ? "bg-emerald-100 text-emerald-800" : m > -20000000 ? "bg-amber-100 text-amber-800" : "bg-red-100 text-red-800 font-black";
                return (
                  <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                    <div className="h-1.5 bg-gradient-to-r from-purple-400 to-indigo-500" />
                    <div className="p-5 space-y-4">
                      <p className="text-xs font-black uppercase tracking-widest text-slate-600">Sensibilidad exportacion — precio USD vs tipo de cambio</p>
                      <p className="text-xs text-slate-400">Margen de exportacion. Verde = ganancia, Rojo = perdida</p>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr>
                              <th className="bg-slate-100 px-2 py-2 text-left text-slate-500 font-black">USD/ton \ Dolar</th>
                              {varDolar.map(d => (
                                <th key={d} className={"px-2 py-2 text-center font-black " + (d === 0 ? "bg-slate-300 text-slate-800" : "bg-slate-100 text-slate-500")}>
                                  {d === 0 ? "Base" : (d > 0 ? "+" : "") + (d * 100).toFixed(0) + "%"}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {varPrecios.map((p) => (
                              <tr key={p}>
                                <td className={"px-2 py-2 font-black text-center " + (p === 0 ? "bg-slate-300 text-slate-800" : "bg-slate-100 text-slate-500")}>
                                  {p === 0 ? "Base" : (p > 0 ? "+" : "") + (p * 100).toFixed(0) + "%"}
                                </td>
                                {varDolar.map(d => {
                                  const m = margenExp(p, d);
                                  return <td key={d} className={"px-2 py-1.5 text-center rounded " + cellCls(m)}>{fmtM(m)}</td>;
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>
                );
              })()}

              {/* ── Indicadores financieros profesionales ────────────── */}
              {(() => {
                const fmt2 = (n) => Math.round(n).toLocaleString("es-AR");
                const pctFmt = (n, dec=1) => n !== null ? (n * 100).toFixed(dec) + "%" : "—";
                const fmtM = (n) => "$" + fmt2(Math.round(n / 1000000)) + "M";

                // ── Valor de activos operativos ────────────────────────────
                const valorRodeoOp = totalStockCampo * (precioNovKg ?? 1800) * (pVacaDescarte ?? 380);
                const valorMejoras   = (campoStore.amorMejoras ?? 0) * 20;  // vida útil 20 años
                const valorMaquinaria= (campoStore.amorMaquinaria ?? 0) * 10; // vida útil 10 años
                const valorHaciendaR = (campoStore.amorHaciendaReproductora ?? 0) * 5; // vida útil 5 años
                const activosTotales = valorRodeoOp + valorMejoras + valorMaquinaria + valorHaciendaR;

                // ── Indicadores ───────────────────────────────────────────
                const margenEBITDA  = ingresosTotales ? ebitda / ingresosTotales : null;
                const margenEBIT    = ingresosTotales ? ebit   / ingresosTotales : null;
                const margenNetoP   = ingresosTotales ? margenNeto / ingresosTotales : null;
                const roa           = activosTotales  ? ebit   / activosTotales  : null;
                const roe           = valorRodeoOp    ? margenNeto / valorRodeoOp : null;
                const rotActivos    = activosTotales  ? ingresosTotales / activosTotales : null;

                const tasaAlt = (global.tasaOportunidadUSD ?? 5) / 100;

                const rotActivosLabel = rotActivos ? (rotActivos.toFixed(2) + "x") : "—";
                const indicadores = [
                  {
                    grupo: "Rentabilidad",
                    items: [
                      { label: "EBITDA", valor: fmtM(ebitda), sub: "Resultado antes de amort. e impuestos", pct: margenEBITDA, pctLabel: "del ingreso total", ok: ebitda > 0 },
                      { label: "EBIT", valor: fmtM(ebit), sub: "Resultado operativo antes de impuestos", pct: margenEBIT, pctLabel: "del ingreso total", ok: ebit > 0 },
                      { label: "Margen neto", valor: fmtM(margenNeto), sub: "Resultado después de todos los impuestos", pct: margenNetoP, pctLabel: "del ingreso total", ok: margenNeto > 0 },
                    ]
                  },
                  {
                    grupo: "Retorno sobre activos",
                    items: [
                      { label: "ROA", valor: pctFmt(roa), sub: "EBIT / Activos operativos · Rodeo + Mejoras + Maquinaria", pct: roa, pctLabel: "retorno anual", ok: roa !== null && roa > tasaAlt, vsAlt: tasaAlt },
                      { label: "ROE", valor: pctFmt(roe), sub: "Margen neto / Capital en hacienda", pct: roe, pctLabel: "retorno sobre capital en hacienda", ok: roe !== null && roe > tasaAlt, vsAlt: tasaAlt },
                    ]
                  },
                  {
                    grupo: "Eficiencia",
                    items: [
                      { label: "Rotación de activos", valor: rotActivosLabel, sub: "Ingresos / Activos, cuántas veces los activos generan ingresos", pct: null, ok: rotActivos !== null && rotActivos > 0.3 },
                      { label: "Activos operativos", valor: fmtM(activosTotales), sub: "Rodeo " + fmtM(valorRodeoOp) + " · Mejoras " + fmtM(valorMejoras) + " · Maq. " + fmtM(valorMaquinaria), pct: null, ok: true },
                    ]
                  },
                ];

                return (
                  <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                    <div className="h-1.5 bg-gradient-to-r from-slate-600 to-slate-800" />
                    <div className="p-5 space-y-5">
                      <div>
                        <p className="text-xs font-black uppercase tracking-widest text-slate-600">📈 Indicadores financieros profesionales</p>
                        <p className="text-xs text-slate-400 mt-0.5">Métricas estándar de análisis financiero aplicadas a la ganadería</p>
                      </div>

                      {indicadores.map((grupo) => (
                        <div key={grupo.grupo} className="space-y-2">
                          <p className="text-xs font-black uppercase tracking-widest text-slate-500 border-b border-slate-200 pb-1">{grupo.grupo}</p>
                          <div className="space-y-2">
                            {grupo.items.map((item) => (
                              <div key={item.label} className={"rounded-2xl px-4 py-3 flex items-start justify-between gap-3 " + (item.ok ? "bg-emerald-50 border border-emerald-200" : "bg-red-50 border border-red-200")}>
                                <div className="flex-1">
                                  <div className="flex items-center gap-2">
                                    <p className="text-sm font-black text-slate-800">{item.label}</p>
                                    {item.vsAlt !== undefined && (
                                      <span className={"text-xs px-2 py-0.5 rounded-full font-bold " + (item.ok ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700")}>
                                        {item.ok ? "Supera tasa alternativa" : "Bajo tasa alternativa"}
                                      </span>
                                    )}
                                  </div>
                                  <p className="text-xs text-slate-500 mt-0.5">{item.sub}</p>
                                </div>
                                <div className="text-right shrink-0">
                                  <p className={"font-mono font-black text-lg " + (item.ok ? "text-emerald-700" : "text-red-600")}>{item.valor}</p>
                                  {item.pct !== null && item.pctLabel && (
                                    <p className="text-xs text-slate-400">{pctFmt(item.pct)} {item.pctLabel}</p>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}

                      <div className="bg-slate-50 border border-slate-200 rounded-2xl p-4 text-xs text-slate-600 space-y-1">
                        <p className="font-black text-slate-700">Cómo leer estos indicadores:</p>
                        <p><b>EBITDA:</b> Margen operativo bruto sin efectos contables. Sirve para comparar entre campos.</p>
                        <p><b>ROA:</b> Cuánto genera cada peso invertido en activos. Compará contra la tasa alternativa ({pctFmt(tasaAlt)}).</p>
                        <p><b>ROE:</b> Cuánto rinde el capital en hacienda. Si está por debajo de la tasa alternativa, conviene vender hacienda y poner el dinero en otro lado.</p>
                        <p><b>Rotación de activos:</b> Cuántas veces los activos se convierten en ingresos. Un valor bajo indica capital subaprovechado.</p>
                        <p className="text-slate-400 italic">Nota: Los activos excluyen el valor de la tierra, que es capital no operativo.</p>
                      </div>
                    </div>
                  </div>
                );
              })()}


              {/* ── Asesor Ganadero IA ── */}
              <AsesorIA
                color="emerald"
                titulo="Análisis del rendimiento de tu campo"
                placeholder="Ej: ¿Qué actividad me conviene potenciar? ¿Qué riesgos ves en mi estructura?"
                contexto={[
                  `Campo: ${hectareas} ha | Stock: ${totalCabAct} cab | ${hectareas ? (totalCabAct/hectareas).toFixed(1) : 0} cab/ha`,
                  `Margen bruto total: $${Math.round(margenBrutoTotal).toLocaleString("es-AR")} (${Math.round(margenBrutoTotal/(dolar||1)).toLocaleString("es-AR")} USD)`,
                  `Margen/ha: $${hectareas ? Math.round(margenBrutoTotal/hectareas).toLocaleString("es-AR") : 0}`,
                  `Cría: ${cabCria} cab | Margen: $${Math.round(margenBrutoCria).toLocaleString("es-AR")}`,
                  `Recría: ${cabRec} cab | Margen: $${Math.round(margenBrutoRec).toLocaleString("es-AR")}`,
                  `Terminación: ${cabTerm} cab | Margen: $${Math.round(margenBrutoTerm).toLocaleString("es-AR")}`,
                  `Rendimiento: ${kgHaAct} kg/ha | Precio novillo: $${precioNovKg.toLocaleString("es-AR")}/kg`,
                  `Costo estructura: $${Math.round(costoEstructuraAnual).toLocaleString("es-AR")}/año`,
                ].join("\n")}
              />

            </div>
          )}
  
          {seccion === "costos" && (
            <div className="space-y-5 sim-zoom-enter">
              <SaveUndoBar
                modificado={snapGastos !== null || snapCampo !== null}
                onGuardar={async () => { await guardarEstado(vacaStore.getState().__userEmail); setSnapGastos(null); setSnapCampo(null); }}
                onDeshacer={() => { deshacerGastos(); deshacerCampo(); }}
              />

              {/* Sanidad y nutrición */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-rose-400 to-pink-400" />
                <div className="p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-black uppercase tracking-widest text-rose-700">💉 Sanidad y nutrición</p>
                    <div className="text-right">
                      <p className="text-xs text-slate-400">Total mes</p>
                      <p className="font-black text-rose-800 text-lg">{fmtMoney(sanidadMes)}</p>
                    </div>
                  </div>
                  <p className="text-xs text-slate-500">Vacunación (aftosa, brucelosis, IBR-DVB), desparasitación, minerales y sales por cabeza al año.</p>
                  <EditField label="Sanidad por cabeza al año" value={campoStore.sanidadPorCabAnio ?? 40000}
                    onChange={v => setCampoStore({ sanidadPorCabAnio: v })}
                    step={5000} prefix="$" hint={`${totalStockCampo} cab × $${(campoStore.sanidadPorCabAnio ?? 40000).toLocaleString("es-AR")} = ${fmtMoney(sanidadAnual)}/año`} />
                </div>
              </div>

              {/* Costo de oportunidad del capital */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-indigo-400 to-purple-400" />
                <div className="p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-black uppercase tracking-widest text-indigo-700">💰 Costo de oportunidad del capital</p>
                    <div className="text-right">
                      <p className="text-xs text-slate-400">Total mes</p>
                      <p className="font-black text-indigo-800 text-lg">{fmtMoney(costoOportunidadMes)}</p>
                    </div>
                  </div>
                  <p className="text-xs text-slate-500">El capital invertido en hacienda tiene un costo de oportunidad — qué dejarías de ganar si lo pusieras en una alternativa segura (LECAP, plazo fijo USD).</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <EditField label="Valor promedio por cabeza" value={global.valorCabPromedio ?? 1500000}
                      onChange={v => vacaStore.getState().setGlobal({ valorCabPromedio: v })}
                      step={100000} prefix="$" hint={`Valor rodeo: ${fmtMoney(valorRodeo)}`} />
                    <EditField label="Tasa anual USD (referencia)" value={global.tasaOportunidadUSD ?? 5}
                      onChange={v => vacaStore.getState().setGlobal({ tasaOportunidadUSD: v })}
                      step={0.5} suffix="%" hint={`${fmtMoney(costoOportunidadAnual)}/año perdidos vs alternativa`} />
                  </div>
                </div>
              </div>
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-violet-400 to-purple-400" />
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-black uppercase tracking-widest text-violet-700">👷 Empleados</p>
                    <div className="text-right">
                      <p className="text-xs text-slate-400">Total mes</p>
                      <p className="font-black text-violet-800 text-lg">{fmtMoney(totalEmpleadosMes)}</p>
                      <p className="text-xs text-emerald-600">{usd(totalEmpleadosMes)}</p>
                    </div>
                  </div>
                  {empleados.map((emp, i) => (
                    <div key={i} className="section-violet rounded-2xl border-2 p-4 space-y-3">
                      <div className="flex items-center justify-between">
                        <p className="text-sm font-black text-violet-800">{emp.rol}</p>
                        <div className="text-right">
                          <p className="text-xs text-slate-400">Costo total/mes</p>
                          <p className="font-mono font-black text-violet-700">{fmtMoney(costoMensualEmpleado(emp))}</p>
                          <p className="text-xs text-emerald-600">{usd(costoMensualEmpleado(emp))}</p>
                        </div>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <EditField label="Cantidad" value={emp.cantidad} onChange={setEmp(i,"cantidad")} minVal={1} />
                        <EditField label="Sueldo base / mes" value={emp.sueldo} onChange={setEmp(i,"sueldo")} step={50000} prefix="$" usdVal={usd(emp.sueldo)} />
                        <EditField label="Cargas sociales (%)" value={emp.cargasSociales} onChange={setEmp(i,"cargasSociales")} step={1} suffix="%" hint="30% a 65%" />
                        <EditField label="Premio / mes" value={emp.premio} onChange={setEmp(i,"premio")} step={50000} prefix="$" usdVal={usd(emp.premio)} />
                      </div>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={emp.aguinaldo} onChange={e=>setEmp(i,"aguinaldo")(e.target.checked)} />
                        <span className="text-xs text-slate-600 font-semibold">Incluir aguinaldo (SAC)</span>
                      </label>
                    </div>
                  ))}
                  <button onClick={() => setEmpleados(p => [...p, { rol:"Nuevo empleado", cantidad:1, sueldo:900000, aguinaldo:true, cargasSociales:45, premio:0 }])}
                    className="w-full py-2.5 rounded-xl border-2 border-dashed border-violet-300 text-violet-500 text-xs font-black uppercase tracking-widest hover:bg-violet-50 transition-colors">
                    + Agregar empleado
                  </button>
                </div>
              </div>
  
              {/* Maquinaria */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-sky-400 to-cyan-400" />
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-black uppercase tracking-widest text-sky-700">🚜 Maquinaria</p>
                    <div className="text-right">
                      <p className="text-xs text-slate-400">Total mes</p>
                      <p className="font-black text-sky-800 text-lg">{fmtMoney(costoMaqMes)}</p>
                      <p className="text-xs text-emerald-600">{usd(costoMaqMes)}</p>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <EditField label="Cantidad tractores" value={maquinaria.tractores} onChange={v=>setMaquinaria(p=>({...p,tractores:v}))} minVal={0} />
                    <EditField label="Mantenimiento / tractor / mes" value={maquinaria.mantenimientoMes} onChange={v=>setMaquinaria(p=>({...p,mantenimientoMes:v}))} step={10000} prefix="$" usdVal={usd(maquinaria.mantenimientoMes)} />
                  </div>
                </div>
              </div>
  
              {/* Rolados */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-green-400 to-emerald-400" />
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-black uppercase tracking-widest text-green-700">🌾 Rolados y pastura</p>
                    <div className="text-right">
                      <p className="text-xs text-slate-400">Costo anual</p>
                      <p className="font-black text-green-800 text-lg">{fmtMoney(costoRoladoAnual)}</p>
                      <p className="text-xs text-emerald-600">{usd(costoRoladoAnual)}</p>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <EditField label="Hectáreas roladas" value={roladoState.hectareas} onChange={v=>setRolado(p=>({...p,hectareas:v}))} step={10} suffix=" ha" />
                    <EditField label="Litros gasoil / ha" value={roladoState.litrosGasoilHa} onChange={v=>setRolado(p=>({...p,litrosGasoilHa:v}))} step={5} suffix=" L/ha" hint="Entre 50 y 150 L/ha" />
                    <EditField label="Has. siembra / resiembra" value={roladoState.siembraHa} onChange={v=>setRolado(p=>({...p,siembraHa:v}))} step={10} suffix=" ha" />
                    <EditField label="Costo siembra / ha" value={roladoState.costoSiembraHa} onChange={v=>setRolado(p=>({...p,costoSiembraHa:v}))} step={1000} prefix="$" usdVal={usd(roladoState.costoSiembraHa)} />
                  </div>
                  <div className="bg-green-50 border border-green-200 rounded-xl p-3 grid grid-cols-3 gap-3 text-center">
                    <div><p className="text-xs text-green-600">Litros totales</p><p className="font-black text-green-900">{fmt(roladoState.hectareas*roladoState.litrosGasoilHa)} L</p></div>
                    <div><p className="text-xs text-green-600">Costo gasoil</p><p className="font-black text-green-900">{fmtMoney(costoGasoilRolado)}</p><p className="text-xs text-emerald-600">{usd(costoGasoilRolado)}</p></div>
                    <div><p className="text-xs text-green-600">Costo siembra</p><p className="font-black text-green-900">{fmtMoney(costoSiembra)}</p><p className="text-xs text-emerald-600">{usd(costoSiembra)}</p></div>
                  </div>
                </div>
              </div>
  
              {/* Viajes */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-orange-400 to-red-400" />
                <div className="p-5 space-y-4">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-black uppercase tracking-widest text-orange-700">🚗 Viajes al campo</p>
                    <div className="text-right">
                      <p className="text-xs text-slate-400">Total mes</p>
                      <p className="font-black text-orange-800 text-lg">{fmtMoney(costoViajesMes)}</p>
                      <p className="text-xs text-emerald-600">{usd(costoViajesMes)}</p>
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <EditField label="Viajes por mes" value={viajesState.viajesAlMes} onChange={v=>setViajes(p=>({...p,viajesAlMes:v}))} minVal={1} suffix=" v/mes" />
                    <EditField label="Km por viaje" value={viajesState.kmPorViaje} onChange={v=>setViajes(p=>({...p,kmPorViaje:v}))} step={10} suffix=" km" />
                    <EditField label="Consumo cada 100 km" value={viajesState.litrosCada100} onChange={v=>setViajes(p=>({...p,litrosCada100:v}))} step={1} suffix=" L" />
                  </div>
                  <div className="bg-orange-50 border border-orange-200 rounded-xl p-3 grid grid-cols-3 gap-3 text-center">
                    <div><p className="text-xs text-orange-600">Km totales/mes</p><p className="font-black text-orange-900">{fmt(viajesState.viajesAlMes*viajesState.kmPorViaje)} km</p></div>
                    <div><p className="text-xs text-orange-600">Litros/mes</p><p className="font-black text-orange-900">{fmt(Math.round(litrosTotalesMes))} L</p></div>
                    <div><p className="text-xs text-orange-600">Costo gasoil/mes</p><p className="font-black text-orange-900">{fmtMoney(costoViajesMes)}</p><p className="text-xs text-emerald-600">{usd(costoViajesMes)}</p></div>
                  </div>
                </div>
              </div>
  
              {/* Resumen anual */}
              <div className="bg-white rounded-3xl p-5 section-lime" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <p className="text-[11px] font-extrabold uppercase tracking-widest text-slate-400 mb-4">Resumen costos anuales</p>
                <div className="space-y-2 mb-4">
                  {[
                    ["👷 Empleados",           totalEmpleadosMes*12,        "violet"],
                    ["🚜 Maquinaria",           costoMaqMes*12,              "sky"],
                    ["🌾 Rolados/pastura",      costoRoladoAnual,            "green"],
                    ["🚗 Viajes",               costoViajesMes*12,           "orange"],
                    ["💉 Sanidad y nutrición",  sanidadAnual,                "rose"],
                  ].map(([l,v,c]) => (
                    <div key={l} className="flex items-center justify-between py-1.5 border-b border-slate-100">
                      <span className="text-sm text-slate-600">{l}</span>
                      <div className="text-right">
                        <span className="font-mono font-black text-slate-800">{fmtMoney(v)}</span>
                        <span className="text-xs text-emerald-600 ml-2">{usd(v)}</span>
                      </div>
                    </div>
                  ))}
                  <div className="flex items-center justify-between py-1.5 border-b border-dashed border-indigo-200">
                    <span className="text-sm text-indigo-600">💰 Costo oportunidad capital</span>
                    <div className="text-right">
                      <span className="font-mono font-black text-indigo-700">{fmtMoney(costoOportunidadAnual)}</span>
                      <span className="text-xs text-indigo-400 ml-2 italic">no operativo</span>
                    </div>
                  </div>
                </div>
                <div className="flex items-center justify-between pt-2">
                  <span className="text-sm font-black text-emerald-800">Total operativo anual</span>
                  <div className="text-right">
                    <p className="font-black text-emerald-900 text-2xl">{fmtMoney(totalCostosMes * 12)}</p>
                    <p className="text-sm text-emerald-700 font-bold">{usd(totalCostosMes * 12)}</p>
                  </div>
                </div>
                <div className="flex items-center justify-between pt-2 border-t border-dashed border-indigo-200 mt-2">
                  <span className="text-sm font-black text-indigo-700">Total incl. oportunidad</span>
                  <div className="text-right">
                    <p className="font-black text-indigo-800 text-xl">{fmtMoney(totalCostosMes * 12 + costoOportunidadAnual)}</p>
                  </div>
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <div className="bg-white rounded-xl border border-emerald-200 p-3 text-center">
                    <p className="text-xs text-slate-400">Costo / cab / mes</p>
                    <p className="font-black text-slate-800 text-xl">${fmt(costoPorCabMes)}</p>
                    <p className="text-xs text-emerald-600">{usd(costoPorCabMes)}</p>
                  </div>
                  <div className="bg-white rounded-xl border border-emerald-200 p-3 text-center">
                    <p className="text-xs text-slate-400">Costo / cab / año</p>
                    <p className="font-black text-slate-800 text-xl">${fmt(costoPorCabMes*12)}</p>
                    <p className="text-xs text-emerald-600">{usd(costoPorCabMes*12)}</p>
                  </div>
                </div>
              </div>

              {/* Amortizaciones */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-orange-400 to-amber-500" />
                <div className="p-5 space-y-4">
                  <p className="text-xs font-black uppercase tracking-widest text-orange-700">📉 Amortizaciones anuales</p>
                  <p className="text-xs text-slate-400">Pérdida de valor de activos. Bajan del margen bruto para llegar al EBIT.</p>
                  <EditField label="Mejoras (alambrados, aguadas, corrales)" value={campoStore.amorMejoras??0} onChange={v=>setCampoStore({amorMejoras:v})} step={50000} prefix="$" suffix="/año" hint="Vida útil 20 años → valor total ÷ 20" />
                  <EditField label="Hacienda reproductora (toros)" value={campoStore.amorHaciendaReproductora??0} onChange={v=>setCampoStore({amorHaciendaReproductora:v})} step={50000} prefix="$" suffix="/año" hint="Vida útil 5 años → (cab × precio) ÷ 5" />
                  <EditField label="Maquinaria e implementos" value={campoStore.amorMaquinaria??0} onChange={v=>setCampoStore({amorMaquinaria:v})} step={50000} prefix="$" suffix="/año" hint="Vida útil 10 años → valor total ÷ 10" />
                </div>
              </div>

              {/* Impuestos estimados */}
              <div className="bg-white rounded-3xl overflow-hidden" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5 bg-gradient-to-r from-red-400 to-rose-500" />
                <div className="p-5 space-y-4">
                  <p className="text-xs font-black uppercase tracking-widest text-red-700">🏛️ Impuestos estimados</p>
                  <p className="text-xs text-slate-400">Estimativos — consultar con tu contador.</p>
                  <EditField label="Ingresos Brutos (% sobre ventas)" value={campoStore.pctIIBB??3} onChange={v=>setCampoStore({pctIIBB:v})} step={0.5} suffix="%" hint="3-3.5% típico en Buenos Aires" />
                  <EditField label="Ganancias (% sobre utilidad neta)" value={campoStore.pctGanancias??35} onChange={v=>setCampoStore({pctGanancias:v})} step={5} suffix="%" hint="35% personas jurídicas / 15-35% físicas" />
                  <EditField label="Inmobiliario rural ($/año)" value={campoStore.inmobiliarioAnual??0} onChange={v=>setCampoStore({inmobiliarioAnual:v})} step={50000} prefix="$" suffix="/año" />
                  <EditField label="Tasas viales y sanitarias ($/año)" value={campoStore.tasasAnuales??0} onChange={v=>setCampoStore({tasasAnuales:v})} step={10000} prefix="$" suffix="/año" hint="SENASA, municipales, viales, etc." />
                  <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-3">⚠️ Los impuestos reales dependen de tu situación impositiva. Consultá con tu contador.</p>
                </div>
              </div>
            </div>
          )}
  
          {/* ══════════════════════════════════════════════════════════════
              COTIZACIONES
          ══════════════════════════════════════════════════════════════ */}
          {seccion === "config" && (
            <div className="sim-zoom-enter space-y-4">
              <SaveUndoBar
                modificado={snapGlobal !== null}
                onGuardar={async () => { await guardarEstado(vacaStore.getState().__userEmail); setSnapGlobal(null); }}
                onDeshacer={deshacerGlobal}
              />
              <div className="rounded-3xl p-5 max-w-lg" style={{ background: "#fff", border: "1px solid #E6EBE5" }}>
                <div className="flex items-center gap-3 mb-1">
                  <span className="w-11 h-11 flex items-center justify-center text-xl shrink-0" style={{ borderRadius: 16, background: "#EAF1F0" }}>🛟</span>
                  <div>
                    <p className="text-base font-bold tracking-tight" style={{ fontFamily: DISPLAY, color: "#163049" }}>Respaldo de datos</p>
                    <p className="text-xs" style={{ color: "#66767B" }}>Guardá una copia de todo tu campo, o restaurá una anterior.</p>
                  </div>
                </div>
                <div className="flex flex-col sm:flex-row gap-2 mt-3">
                  <button onClick={() => { if (descargarRespaldo()) onToast?.("✅ Respaldo descargado", "success"); else onToast?.("No se pudo descargar el respaldo", "warn"); }}
                    className="flex-1 py-3 rounded-xl font-black text-sm text-white" style={{ background: "#163D44" }}>
                    ⬇ Descargar respaldo
                  </button>
                  <button onClick={() => { const el = document.getElementById("input-respaldo-soypekun"); if (el) el.click(); }}
                    className="flex-1 py-3 rounded-xl font-black text-sm" style={{ background: "#fff", border: "1px solid #C9D6CC", color: "#163D44" }}>
                    ⬆ Restaurar respaldo
                  </button>
                  <input id="input-respaldo-soypekun" type="file" accept="application/json,.json" style={{ display: "none" }}
                    onChange={async (e) => {
                      const file = e.target.files && e.target.files[0];
                      e.target.value = "";
                      if (!file) return;
                      if (!window.confirm("Restaurar este respaldo REEMPLAZA todos los datos actuales de tu campo por los del archivo. Conviene descargar un respaldo del estado actual antes, por las dudas.\n\n¿Continuar?")) return;
                      try {
                        await restaurarRespaldo(file);
                        alert("✅ Respaldo restaurado. La app se va a recargar para aplicar los datos.");
                        window.location.reload();
                      } catch (err) {
                        alert("❌ " + (err.message || "No se pudo restaurar el respaldo."));
                      }
                    }} />
                </div>
                <p className="text-[11px] mt-2 leading-relaxed" style={{ color: "#8A9A9E" }}>El respaldo es un archivo .json con TODO: stock, movimientos, pastaje, años cerrados y cotizaciones. Guardalo en tu compu o mandátelo por mail. Restaurar reemplaza todo lo actual — descargá uno antes, por las dudas.</p>
              </div>
              <div className="bg-white rounded-3xl overflow-hidden max-w-lg" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
                <div className="h-1.5" style={{ background:"linear-gradient(90deg,#163D44,#1E5059)" }} />
                <div className="p-5 space-y-5">
                  <p className="text-[11px] font-extrabold uppercase tracking-widest text-slate-400">Variables de referencia global</p>
                  <EditField label="Precio novillo gordo ($/kg)" value={global.precioNovilloInmag ?? 1800}
                    onChange={v => { vacaStore.getState().setGlobal({ precioNovilloInmag: v }); }}
                    step={50} prefix="$" suffix="/kg"
                    hint="Usado en Terminación y proyecciones. Novillo pesado terminado (feedlot)." />
                  <EditField label="Precio novillo invernada ($/kg)" value={global.precioNovilloInvernada ?? (global.precioNovilloInmag ?? 1800)}
                    onChange={v => { vacaStore.getState().setGlobal({ precioNovilloInvernada: v }); }}
                    step={50} prefix="$" suffix="/kg"
                    hint="Usado en Recría. Novillo de invernada (~280-320 kg) que sale de recría." />
                  <EditField label="Precio invernada / ternero ($/kg)" value={global.precioInvernada ?? 1600}
                    onChange={v => { vacaStore.getState().setGlobal({ precioInvernada: v }); }}
                    step={50} prefix="$" suffix="/kg"
                    hint="Usado en Cría (terneros al destete). Precio ternero destete / invernada liviana." />
                  <EditField label="Cotización del dólar ($/USD)" value={dolar} onChange={setDolar} step={10} prefix="$" hint="Dólar oficial — se usa para exportación de carne (liquidación al tipo de cambio oficial)" />
                  <EditField label="Retenciones exportación (%)" value={global.retencionCarne ?? 5}
                    onChange={v => { vacaStore.getState().setGlobal({ retencionCarne: v }); }}
                    step={0.5} suffix="%" hint="Derechos de exportación sobre novillo (Hilton/UE481). Novillo: 5% · Vaca conserva: 0%." />
                  <EditField label="Gastos de comercialización (%)" value={global.pctComercializacion ?? 4}
                    onChange={v => { vacaStore.getState().setGlobal({ pctComercializacion: v }); }}
                    step={0.5} suffix="%" hint="Comisión del consignatario + flete + guías sobre las ventas de hacienda. Típico 3-5%." />
                  <EditField label="Alquiler equivalente (kg nov/ha/año)" value={global.alquilerKgHaAnio ?? 0}
                    onChange={v => { vacaStore.getState().setGlobal({ alquilerKgHaAnio: v }); }}
                    step={5} suffix="kg" hint="Costo de oportunidad de la tierra: lo que te pagarían de alquiler por ha, en kg de novillo. 0 = no lo contás." />
                  <EditField label="Precio del gasoil ($/L)" value={gasoil} onChange={setGasoil} step={10} prefix="$" usdVal={usd(gasoil)} hint="Se usa para calcular rolados y viajes" />
                  <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2">
                    <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Ejemplo de conversiones</p>
                    <div className="flex justify-between text-sm"><span className="text-slate-500">$1.000.000</span><span className="font-bold text-emerald-700">{usd(1000000)}</span></div>
                    <div className="flex justify-between text-sm"><span className="text-slate-500">$5.000.000</span><span className="font-bold text-emerald-700">{usd(5000000)}</span></div>
                    <div className="flex justify-between text-sm"><span className="text-slate-500">$10.000.000</span><span className="font-bold text-emerald-700">{usd(10000000)}</span></div>
                  </div>
                </div>
              </div>
            </div>




          )}

          {seccion === "semaforo" && (() => {
            const inds = [];
            const est = (v, ok, mid) => v == null ? "info" : (v >= ok ? "verde" : v >= mid ? "amarillo" : "rojo");
            // 1) Preñez
            inds.push({ icon: "🐄", label: "% Preñez", valor: pctPreniezAgg == null ? "—" : pctPreniezAgg, unidad: pctPreniezAgg == null ? "" : "%",
              estado: pctPreniezAgg == null ? "info" : est(pctPreniezAgg, 90, 82),
              detalle: pctPreniezAgg == null ? "Cargá un tacto/eco para medir la preñez." : pctPreniezAgg >= 90 ? "Preñez muy buena, el rodeo está fértil." : pctPreniezAgg >= 82 ? "Aceptable, pero hay margen para mejorar (nutrición, sanidad, toros)." : "Baja. Revisá condición corporal, toros y sanidad reproductiva.",
              umbral: "≥90% muy bien · 82-90% aceptable · <82% baja" });
            // 2) Destete
            inds.push({ icon: "🐮", label: "% Destete", valor: pctDesteteAgg == null ? "—" : pctDesteteAgg, unidad: "%",
              estado: est(pctDesteteAgg, 85, 75),
              detalle: pctDesteteAgg >= 85 ? "Muy buena eficiencia: la mayoría de lo preñado llega al destete." : pctDesteteAgg >= 75 ? "Aceptable. Ojo con mortandad perinatal y manejo del ternero." : "Baja. Se pierden terneros entre parición y destete.",
              umbral: "≥85% muy bien · 75-85% aceptable · <75% baja" });
            // 3) Carga EV/ha
            const cargaHa = hectareas > 0 ? evTotal / hectareas : 0;
            const cargaEst = cargaHa >= 0.8 && cargaHa <= 1.1 ? "verde" : (cargaHa >= 0.6 && cargaHa < 1.3) ? "amarillo" : "rojo";
            inds.push({ icon: "🌱", label: "Carga animal", valor: Math.round(cargaHa * 100) / 100, unidad: "EV/ha",
              estado: cargaEst,
              detalle: cargaHa < 0.6 ? "Campo subutilizado: podés cargar más hacienda o tomar pastaje." : cargaHa > 1.3 ? "Sobrecarga: riesgo de faltante de pasto y pérdida de estado." : "Carga en zona óptima para la receptividad típica.",
              umbral: "≈1,0 EV/ha (zona templada). Ajustá a tu receptividad real" });
            // 4) Estructura / ingreso
            const pctEstr = ingresosTotales > 0 ? Math.round(costoEstructuraAnual / ingresosTotales * 100) : null;
            inds.push({ icon: "🏗️", label: "Estructura / ingreso", valor: pctEstr == null ? "—" : pctEstr, unidad: "%",
              estado: pctEstr == null ? "info" : (pctEstr <= 25 ? "verde" : pctEstr <= 40 ? "amarillo" : "rojo"),
              detalle: pctEstr == null ? "Cargá ingresos y costos de estructura." : pctEstr <= 25 ? "Estructura liviana respecto a lo que factura el campo." : pctEstr <= 40 ? "Estructura media. Vigilá que no crezca más que el ingreso." : "Estructura pesada: se come buena parte del ingreso.",
              umbral: "<25% liviana · 25-40% media · >40% pesada" });
            // 5) Resultado real / ha vs alquiler
            const resHa = hectareas > 0 ? Math.round(margenNetoReal / hectareas) : 0;
            const alquilerHa = (alquilerKgHa || 0) * precioNovKg;
            const resEst = margenNetoReal < 0 ? "rojo" : (alquilerHa > 0 ? (resHa >= alquilerHa ? "verde" : "amarillo") : (resHa > 0 ? "verde" : "rojo"));
            inds.push({ icon: "💰", label: "Resultado real / ha", valor: "$" + (resHa || 0).toLocaleString("es-AR"), unidad: "/ha",
              estado: resEst,
              detalle: margenNetoReal < 0 ? "El negocio no cubre el costo de oportunidad (capital + tierra): destruye valor." : alquilerHa > 0 ? (resHa >= alquilerHa ? "La ganadería le gana al alquilar el campo. Bien parado." : "Da positivo pero rinde menos que alquilar la tierra.") : (resHa > 0 ? "Resultado real positivo tras costo de capital." : "Resultado real negativo."),
              umbral: alquilerHa > 0 ? ("Alquiler equivalente: $" + Math.round(alquilerHa).toLocaleString("es-AR") + "/ha") : "Cargá el alquiler de tu zona en Cotizaciones para comparar" });
            // 6) Relación toro / vaca
            const nVacas = (criaDatos.vacas || 0), nToros = (criaDatos.toros || 0);
            const pctToro = nVacas > 0 ? Math.round(nToros / nVacas * 1000) / 10 : null;
            inds.push({ icon: "🐂", label: "Relación toro / vaca", valor: pctToro == null ? "—" : pctToro, unidad: "%",
              estado: pctToro == null ? "info" : (pctToro >= 3 && pctToro <= 5 ? "verde" : (pctToro >= 2 && pctToro < 7) ? "amarillo" : "rojo"),
              detalle: pctToro == null ? "Cargá vacas y toros." : pctToro < 2 ? "Faltan toros para el servicio: riesgo de baja preñez." : pctToro > 7 ? "Sobran toros: capital ocioso, podés vender alguno." : "Relación de servicio correcta (~1 toro cada 25-30 vacas).",
              umbral: "3-5% (1 toro cada 20-33 vacas)" });
            // 7) Mortandad cría
            const mort = criaDatos.pctMortandadCria ?? 2;
            inds.push({ icon: "⚠️", label: "Mortandad cría", valor: mort, unidad: "%",
              estado: mort <= 3 ? "verde" : mort <= 6 ? "amarillo" : "rojo",
              detalle: mort <= 3 ? "Mortandad baja, dentro de lo esperado." : mort <= 6 ? "Algo alta: revisá sanidad y manejo de parición." : "Alta: hay un problema sanitario o de manejo que atacar.",
              umbral: "<3% normal · 3-6% atención · >6% alta" });
            // 8) Relación flaco / gordo (señal de mercado)
            const ratioFG = precioNovKg > 0 ? Math.round((precioInvKg / precioNovKg) * 100) / 100 : null;
            inds.push({ icon: "⚖️", label: "Relación flaco / gordo", valor: ratioFG == null ? "—" : ratioFG, unidad: "x",
              estado: "info",
              detalle: ratioFG == null ? "Cargá los precios en Cotizaciones." : ratioFG >= 1.35 ? "El ternero está caro respecto al gordo: conviene retener/vender flaco y no comprar para recriar." : ratioFG <= 1.1 ? "El ternero está barato: buen momento para comprar y recriar." : "Relación flaco/gordo en niveles normales.",
              umbral: "Ternero ÷ novillo gordo ($/kg). Alto = flaco caro" });
            return <SemaforoNegocio indicadores={inds} />;
          })()}
          {seccion === "historico" && (() => {
            const _ingAnio = Math.round((ingresoCria||0)+(ingresoRecria||0)+(ingresoTerm||0)+(ingresoPastaje||0)+(hiltonIngresoPesos||0)+(ue481IngresoPesos||0)+(ingresoVentas||0));
            const _costoEst = Math.round(costoEstructuraAnual||0);
            const _margen = _ingAnio - _costoEst;
            const _costoOp = Math.round(totalStockCampo * ((global.valorCabPromedio)||1500000) * ((global.tasaOportunidadUSD||5)/100));
            const actual = {
              ano: anoGanadero,
              totalStock: totalStockCampo,
              kgTotalAnio: kgTotalAct,
              kgHaAnio: kgHaAct,
              evPorHa: hectareas ? Math.round((evTotal/hectareas)*100)/100 : 0,
              pctDestete: pctDesteteAgg,
              totalDest: totalDestetadosReal,
              ingresoAnio: _ingAnio,
              costoEst: _costoEst,
              margenAnio: _margen,
              costoOpAnio: _costoOp,
              rendimientoReal: _margen - _costoOp,
            };
            return (
              <VistaHistorico
                historialAnos={historialAnos}
                actual={anoViendo ? null : actual}
                onVerAno={(a) => { setAnoViendo(a); setSeccion("stock"); }}
                onEditarNota={(a, nota) => { const h = { ...historialAnos }; if (h[a]) { h[a] = { ...h[a], nota }; vacaStore.setState({ historialAnos: h }); } }}
              />
            );
          })()}
          {seccion === "pastaje" && (
            <PastajeCampo
              pastaje={campoPastaje}
              setPastaje={setCampoPastaje}
              precioNovillo={precioNovilloGlobal} anoGanadero={anoGanadero}
              stockPropio={{ cria, recria, terminacion }}
              onToast={onToast || ((msg) => {})}
            />
          )}
        </div>
      </div>
    </div>
  </div>
  );
} // end MiCampo

function Dashboard({ userEmail, global, gastos, simulaciones = [], onNavigate, onLogout }) {
  const primerNombre = userEmail ? userEmail.split("@")[0] : "Productor";
  const inicial = primerNombre.charAt(0).toUpperCase();
  const hora = new Date().getHours();
  const saludo = hora < 12 ? "Buenos días" : hora < 19 ? "Buenas tardes" : "Buenas noches";

  const chip = {
    fontSize: 12, fontWeight: 700, color: "#5A6B6E", background: "#F1F4F0",
    border: "1px solid #E6EBE5", padding: "5px 11px", borderRadius: 999,
  };
  const cardBase = {
    background: "#fff", border: "1px solid #E6EBE5", borderRadius: 24,
    overflow: "hidden", boxShadow: "0 1px 2px rgba(22,48,73,.04)",
    transition: "transform .2s, box-shadow .2s", cursor: "pointer",
    textAlign: "left", width: "100%", padding: 0, fontFamily: SANS,
  };
  const hover = (e, on, shadow) => {
    e.currentTarget.style.transform = on ? "translateY(-4px)" : "none";
    e.currentTarget.style.boxShadow = on ? shadow : "0 1px 2px rgba(22,48,73,.04)";
  };

  return (
    <div style={{ minHeight: "100vh", background: "#F4F7F3", fontFamily: SANS, color: "#1B2A2E" }}>
      {/* Header */}
      <div style={{ background: "#fff", borderBottom: "1px solid #E6EBE5", position: "sticky", top: 0, zIndex: 10 }}>
        <div style={{ maxWidth: 1060, margin: "0 auto", padding: "16px clamp(20px,4vw,32px)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
          <img src={`data:image/png;base64,${LOGO_B64}`} alt="SoyPekun" style={{ height: 34, width: "auto" }} />
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: "#66767B" }}>Hola, <span style={{ color: "#163049", fontWeight: 800 }}>{primerNombre}</span></span>
            <span style={{ width: 38, height: 38, borderRadius: "50%", background: "#163D44", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 800, fontSize: 15 }}>{inicial}</span>
            {onLogout && (
              <button onClick={onLogout} style={{ background: "none", border: "1px solid #E1E7E1", cursor: "pointer", color: "#66767B", fontWeight: 700, fontSize: 12.5, fontFamily: SANS, padding: "8px 12px", borderRadius: 10 }}>Salir</button>
            )}
          </div>
        </div>
      </div>

      <div style={{ maxWidth: 1060, margin: "0 auto", padding: "clamp(28px,4vw,44px) clamp(20px,4vw,32px) 60px" }}>
        <h1 style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: "clamp(26px,3.2vw,36px)", letterSpacing: "-.02em", margin: "0 0 6px", color: "#163049" }}>{saludo}, {primerNombre} 👋</h1>
        <p style={{ fontSize: 15.5, color: "#66767B", margin: "0 0 30px", fontWeight: 500 }}>¿A dónde querés ir hoy?</p>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(290px,1fr))", gap: 20 }}>
          {/* Mi Campo */}
          <button onClick={() => onNavigate("campo")} style={cardBase}
            onMouseEnter={(e) => hover(e, true, "0 16px 36px rgba(22,48,73,.12)")} onMouseLeave={(e) => hover(e, false)}>
            <div style={{ height: 6, background: "linear-gradient(90deg,#163D44,#1E5059)" }} />
            <div style={{ padding: 26 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18 }}>
                <span style={{ width: 54, height: 54, borderRadius: 16, background: "#EAF1F0", color: "#163D44", display: "flex", alignItems: "center", justifyContent: "center" }}><IcoMap/></span>
                <span style={{ fontSize: 11, fontWeight: 800, color: "#163D44", background: "#EAF1F0", padding: "5px 11px", borderRadius: 999, letterSpacing: ".04em" }}>ESTABLECIMIENTO</span>
              </div>
              <h3 style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 23, letterSpacing: "-.01em", margin: "0 0 8px", color: "#163049" }}>Mi Campo</h3>
              <p style={{ fontSize: 14.5, lineHeight: 1.5, color: "#66767B", margin: "0 0 18px", fontWeight: 500 }}>Stock de hacienda, costos de estructura y gestión de tu establecimiento.</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 7, marginBottom: 22 }}>
                {["Tropas", "Pastaje", "Cobros"].map((s) => <span key={s} style={chip}>{s}</span>)}
              </div>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "#163D44", color: "#fff", padding: "12px 18px", borderRadius: 13, fontWeight: 800, fontSize: 13.5 }}>Ir a Mi Campo <span>→</span></span>
            </div>
          </button>

          {/* Simulador */}
          <button onClick={() => onNavigate("simulador-menu")} style={cardBase}
            onMouseEnter={(e) => hover(e, true, "0 16px 36px rgba(47,157,78,.16)")} onMouseLeave={(e) => hover(e, false)}>
            <div style={{ height: 6, background: "linear-gradient(90deg,#2F9D4E,#46C266)" }} />
            <div style={{ padding: 26 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18 }}>
                <span style={{ width: 54, height: 54, borderRadius: 16, background: "#E9F4EC", color: "#2F9D4E", display: "flex", alignItems: "center", justifyContent: "center" }}><IcoBars/></span>
                <span style={{ fontSize: 11, fontWeight: 800, color: "#2F9D4E", background: "#E9F4EC", padding: "5px 11px", borderRadius: 999, letterSpacing: ".04em" }}>INVERSIÓN</span>
              </div>
              <h3 style={{ fontFamily: DISPLAY, fontWeight: 700, fontSize: 23, letterSpacing: "-.01em", margin: "0 0 8px", color: "#163049" }}>Simulador</h3>
              <p style={{ fontSize: 14.5, lineHeight: 1.5, color: "#66767B", margin: "0 0 18px", fontWeight: 500 }}>Poder de compra, proyecto vientres y comparador de invernada.</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 7, marginBottom: 22 }}>
                {["Poder de compra", "Vientres", "Comparador"].map((s) => <span key={s} style={chip}>{s}</span>)}
              </div>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8, background: "#2F9D4E", color: "#fff", padding: "12px 18px", borderRadius: 13, fontWeight: 800, fontSize: 13.5, boxShadow: "0 8px 18px rgba(47,157,78,.28)" }}>Ir al Simulador <span>→</span></span>
            </div>
          </button>
        </div>

        {simulaciones.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 26, background: "#E9F4EC", border: "1px solid #CFE7D6", padding: "12px 18px", borderRadius: 14 }}>
            <span style={{ width: 30, height: 30, borderRadius: 9, background: "#2F9D4E", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}><IcoTrend/></span>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: "#1F6E33" }}>
              Tenés <strong style={{ fontWeight: 800 }}>{simulaciones.length} simulación{simulaciones.length !== 1 ? "es" : ""}</strong> guardada{simulaciones.length !== 1 ? "s" : ""} — continuá donde dejaste.
            </span>
          </div>
        )}

        <p style={{ textAlign: "center", fontSize: 12, color: "#9AA7A0", margin: "34px 0 0", fontWeight: 500 }}>Los cálculos son estimativos · Consultá con tu asesor antes de invertir</p>
      </div>
    </div>
  );
}

// MAIN
// ═══════════════════════════════════════════════════════════════════════════
const TABS = [
  { id: "poder",     label: "Poder de Compra",  icon: "⇄",  sub: "Triangulación" },
  { id: "vientres",  label: "Proyecto Vientres", icon: "🐄", sub: "Cría & rentabilidad" },
  { id: "invernada", label: "Comparador",         icon: "⚖️", sub: "Invernada vs Feedlot" },
  { id: "chacra",    label: "Chacra Alimento",  icon: "🌽", sub: "Producir vs comprar" },
];

// ── Año ganadero helpers ─────────────────────────────────────────────────────
function getAnoGanaderoActual() {
  const hoy = new Date();
  const año = hoy.getMonth() >= 6 ? hoy.getFullYear() : hoy.getFullYear() - 1;
  return `${año}/${año+1}`;
}


// ═══════════════════════════════════════════════════════════════════════════
// COMPRA DE RECRÍA — Simulador de compra de terneros por lotes
// ═══════════════════════════════════════════════════════════════════════════
function CompraRecria({ onGuardar, onToast, onAgregarAlCampo }) {
  const global = useGlobal();
  const gastos = useGastos();
  const { useState, useCallback, useRef, useEffect } = React;
  const dolar = global?.dolar || 1420;
  const gasoil = global?.precioGasoilL || 1100;
  const inflacionBase = global?.inflacionMensual || 4;
  const [inflacionSim, setInflacionSim] = useState(null); // null = usa la global
  const inflacion = inflacionSim !== null ? inflacionSim : inflacionBase;

  const hoyStr = hoyLocalISO();
  const MESES = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
  const fmt = n => n?.toLocaleString("es-AR") ?? "0";
  const fmtM = n => `$ ${Math.round(n).toLocaleString("es-AR")}`;
  const usd = n => `U$S ${Math.round(n / dolar).toLocaleString("es-AR")}`;

  // ── Estado de lotes ────────────────────────────────────────────────────────
  const nuevoLote = () => ({
    id: Date.now(),
    nombre: "Nuevo lote",
    categoria: "machos",           // machos | hembras
    cabezas: 50,
    pesoEntradaKg: 180,
    precioCompraKg: 2200,          // $/kg vivo
    mesesRecria: 10,
    gdp: 0.6,                      // kg/día
    fechaEntrada: hoyStr,
    // Costos
    fleteEntrada: 8000,            // $/cab
    comisionCompra: 3,             // %
    sanidad: 5000,                 // $/cab (único)
    suplementoMes: 3000,           // $/cab/mes
    pastajeMes: 0,                 // $/cab/mes (si es campo arrendado)
    fleteSalida: 8000,             // $/cab
    comisionVenta: 3,              // %
    // Venta
    modalidadVenta: "invernada",   // invernada | feedlot
    precioVentaKg: (vacaStore.getState().global.precioNovilloInmag ?? 2800),           // $/kg
    diasFeedlot: 60,
    gdpFeedlot: 1.1,
    costoFeedlotCab: 4500,         // $/cab/día
  });

  const [lotes, setLotes] = useState([{ ...nuevoLote(), nombre: "Lote 1", cabezas: 50, pesoEntradaKg: 185, precioCompraKg: 2200 }]);
  const [loteActivo, setLoteActivo] = useState(0);

  const setL = useCallback((idx, key) => val =>
    setLotes(prev => prev.map((l, i) => i === idx ? { ...l, [key]: val } : l)),
  []);

  // ── Cálculos por lote ──────────────────────────────────────────────────────
  const calcLote = (l, inf = inflacion) => {
    const pesoSalida    = Math.round(l.pesoEntradaKg + l.mesesRecria * 30 * l.gdp);
    const pesoVenta     = l.modalidadVenta === "feedlot"
      ? Math.round(pesoSalida + l.diasFeedlot * l.gdpFeedlot)
      : pesoSalida;
    const fechaSalida   = (() => {
      const d = new Date(l.fechaEntrada);
      d.setMonth(d.getMonth() + l.mesesRecria);
      return d;
    })();
    const fechaSalidaStr = `${MESES[fechaSalida.getMonth()]} ${fechaSalida.getFullYear()}`;
    const diasHasta30Jun = (() => {
      const hoy = new Date();
      const anio = hoy.getMonth() >= 6 ? hoy.getFullYear() + 1 : hoy.getFullYear();
      return Math.round((new Date(anio, 5, 30) - hoy) / 86400000);
    })();
    const pasaAnoSiguiente = l.mesesRecria * 30 > diasHasta30Jun;

    // Costos
    const costoCompra       = l.pesoEntradaKg * l.precioCompraKg * l.cabezas;
    const on = (key) => l[key + "On"] !== false; // default true unless explicitly false
    const costoFleteEntrada = on("fleteEntrada") ? l.fleteEntrada * l.cabezas : 0;
    const costoComisionC    = on("comisionCompra") ? costoCompra * l.comisionCompra / 100 : 0;
    const costoSanidad      = on("sanidad") ? l.sanidad * l.cabezas : 0;
    const costoSuplemento   = on("suplementoMes") ? l.suplementoMes * l.cabezas * l.mesesRecria : 0;
    const costoPastaje      = on("pastajeMes") ? l.pastajeMes * l.cabezas * l.mesesRecria : 0;
    const costoFeedlot      = l.modalidadVenta === "feedlot" ? l.costoFeedlotCab * l.cabezas * l.diasFeedlot : 0;

    const ingresoVenta      = pesoVenta * l.precioVentaKg * l.cabezas;
    const costoFleteSalida  = on("fleteSalida") ? l.fleteSalida * l.cabezas : 0;
    const costoComisionV    = on("comisionVenta") ? ingresoVenta * l.comisionVenta / 100 : 0;

    const costoTotal        = costoCompra + costoFleteEntrada + costoComisionC + costoSanidad
                            + costoSuplemento + costoPastaje + costoFeedlot + costoFleteSalida + costoComisionV;
    const margen            = ingresoVenta - costoTotal;

    // ── Inflación: precio mínimo para cubrirla ────────────────────────────────
    // Costo total sin comisión venta (eso depende del precio de venta)
    const costoSinComVenta  = costoTotal - costoComisionV;
    // Inflación acumulada sobre el costo de compra durante los meses de recría
    const inflAcum          = Math.pow(1 + inf / 100, l.mesesRecria) - 1;
    // Precio mínimo invernada: recuperar costo + inflación sobre la inversión
    // pesoSalida * pKg * cab * (1 - comVenta/100) = costoSinComVenta * (1 + inflAcum)
    const costoInflado      = costoSinComVenta * (1 + inflAcum);
    const precioMinInvernada = on("comisionVenta") && l.comisionVenta > 0
      ? Math.round(costoInflado / (pesoSalida * l.cabezas * (1 - l.comisionVenta / 100)))
      : Math.round(costoInflado / Math.max(1, pesoSalida * l.cabezas));
    // Precio mínimo gordo (feedlot): con más kg
    const diasFeedlotMin      = l.diasFeedlot ?? 60;
    const pesoGordo           = Math.round(pesoSalida + diasFeedlotMin * (l.gdpFeedlot ?? 1.1));
    const costoFeedlotMin     = l.costoFeedlotCab * l.cabezas * diasFeedlotMin;
    const costoTotalGordo   = costoInflado + costoFeedlotMin;
    const precioMinGordo    = on("comisionVenta") && l.comisionVenta > 0
      ? Math.round(costoTotalGordo / (pesoGordo * l.cabezas * (1 - l.comisionVenta / 100)))
      : Math.round(costoTotalGordo / Math.max(1, pesoGordo * l.cabezas));
    const inflAcumPct       = Math.round(inflAcum * 100 * 10) / 10;
    const margenPorCab      = l.cabezas > 0 ? Math.round(margen / l.cabezas) : 0;
    const roi               = costoCompra > 0 ? (margen / (costoTotal - costoComisionV - costoFleteSalida) * 100) : 0;

    // Punto de equilibrio: precio venta que hace margen=0
    // ingresoVenta - costoComisionV = costoTotal - costoComisionV - costoFleteSalida + costoFleteSalida
    // peqKg * pesoVenta * cabezas * (1 - comisionVenta/100) = costoTotal - ingresoVenta + costoCompra (sin comision venta)
    const costosSinVenta    = costoCompra + costoFleteEntrada + costoComisionC + costoSanidad + costoSuplemento + costoPastaje + costoFeedlot;
    const peqKg             = l.cabezas > 0 && pesoVenta > 0
      ? Math.round(costosSinVenta / (pesoVenta * l.cabezas * (1 - l.comisionVenta / 100)))
      : 0;

    const kgGanados         = pesoSalida - l.pesoEntradaKg;
    const eficienciaKg      = costosSinVenta > 0 ? Math.round(costosSinVenta / (kgGanados * l.cabezas)) : 0;

    return {
      pesoSalida, pesoVenta, fechaSalidaStr, pasaAnoSiguiente,
      costoCompra, costoFleteEntrada, costoComisionC, costoSanidad,
      costoSuplemento, costoPastaje, costoFeedlot, costoFleteSalida, costoComisionV,
      costoTotal, ingresoVenta, margen, margenPorCab, roi, peqKg, kgGanados, eficienciaKg,
      precioMinInvernada, precioMinGordo, inflAcumPct, pesoGordo,
    };
  };

  const lote   = lotes[loteActivo] || lotes[0];
  const calc   = calcLote(lote);

  // Totales de todos los lotes
  const totales = lotes.reduce((acc, l) => {
    const c = calcLote(l);
    return {
      cabezas:     acc.cabezas + l.cabezas,
      costoTotal:  acc.costoTotal + c.costoTotal,
      ingreso:     acc.ingreso + c.ingresoVenta,
      margen:      acc.margen + c.margen,
    };
  }, { cabezas: 0, costoTotal: 0, ingreso: 0, margen: 0 });

  // ── Mini EditField ─────────────────────────────────────────────────────────
  const EF = ({ label, value, onChange, step = 1, suffix = "", prefix = "", hint = "", minVal = 0, disabled = false }) => {
    const [editing, setEditing] = useState(false);
    const [raw, setRaw] = useState("");
    const decFn = useCallback(() => onChange(Math.max(minVal, Math.round((value - step) * 100) / 100)), [value, step, minVal, onChange]);
    const incFn = useCallback(() => onChange(Math.round((value + step) * 100) / 100), [value, step, onChange]);
    const decLP = useLongPress(decFn, 180);
    const incLP = useLongPress(incFn, 180);
    return (
      <div className={`space-y-1 ${disabled ? "opacity-40 pointer-events-none" : ""}`}>
        <span className="text-xs text-slate-500 font-semibold">{label}</span>
        <div className="flex items-center gap-1">
          <button {...decLP}
            className="w-8 h-8 rounded-lg bg-slate-800 text-white font-black text-sm flex items-center justify-center active:scale-95 touch-manipulation select-none">−</button>
          <div className="flex-1 relative">
            {prefix && !editing && <span className="absolute left-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none">{prefix}</span>}
            <input
              type={editing ? "number" : "text"}
              inputMode="numeric"
              value={editing ? raw : (prefix ? value.toLocaleString("es-AR") : value.toLocaleString("es-AR") + (suffix ? "" : ""))}
              readOnly={!editing}
              onFocus={e => { setEditing(true); setRaw(String(value)); setTimeout(() => e.target.select(), 0); }}
              onChange={e => setRaw(e.target.value)}
              onBlur={() => {
                setEditing(false);
                const n = parseFloat(raw.replace(",", "."));
                if (!isNaN(n)) onChange(Math.max(minVal, Math.round(n * 100) / 100));
                setRaw("");
              }}
              onKeyDown={e => { if (e.key === "Enter") e.target.blur(); }}
              className="w-full bg-slate-50 border-2 border-slate-200 rounded-xl py-1.5 text-center font-mono font-black text-sm text-slate-800 focus:outline-none focus:border-blue-400 [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none cursor-text"
            />
            {suffix && !editing && <span className="absolute right-2 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none">{suffix}</span>}
          </div>
          <button {...incLP}
            className="w-8 h-8 rounded-lg bg-slate-800 text-white font-black text-sm flex items-center justify-center active:scale-95 touch-manipulation select-none">+</button>
        </div>
        {hint && <p className="text-xs text-slate-400 italic">{hint}</p>}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <span className="w-11 h-11 rounded-2xl flex items-center justify-center text-xl shrink-0" style={{ background: "#E2F0FB", color: "#2374B5" }}>🐂</span>
          <div>
            <p className="text-lg font-bold tracking-tight" style={{ fontFamily: "'Space Grotesk','Plus Jakarta Sans',sans-serif", color: "#163049" }}>Compra de Recría</p>
            <p className="text-sm" style={{ color: "#66767B" }}>Simulá terneros por lote — costos, GDP y rentabilidad</p>
          </div>
        </div>
        <button onClick={() => { const l = { ...nuevoLote(), nombre: `Lote ${lotes.length + 1}` }; setLotes(p => [...p, l]); setLoteActivo(lotes.length); }}
          className="flex items-center gap-2 bg-blue-600 hover:bg-blue-700 text-white font-black text-xs px-4 py-2.5 rounded-xl transition-all active:scale-95">
          + Agregar lote
        </button>
      </div>

      {/* Tabs de lotes */}
      <div className="flex gap-2 flex-wrap">
        {lotes.map((l, i) => {
          const c = calcLote(l);
          return (
            <button key={l.id} onClick={() => setLoteActivo(i)}
              className={`flex items-center gap-2 px-3 py-2 rounded-xl text-xs font-black transition-all ${loteActivo === i ? "bg-slate-800 text-white shadow-md" : "bg-white border-2 border-slate-200 text-slate-500 hover:border-slate-400"}`}>
              <span>{l.categoria === "machos" ? "♂" : "♀"}</span>
              <span>{l.nombre}</span>
              <span className={`text-xs px-1.5 py-0.5 rounded-full ${c.margen >= 0 ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-600"}`}>
                {c.margen >= 0 ? "+" : ""}{Math.round(c.margen / 1000000 * 10) / 10}M
              </span>
              {lotes.length > 1 && (
                <span onClick={e => { e.stopPropagation(); setLotes(p => p.filter((_, j) => j !== i)); setLoteActivo(Math.max(0, i - 1)); }}
                  className="ml-1 text-slate-300 hover:text-red-400 transition-colors">✕</span>
              )}
            </button>
          );
        })}
      </div>

      {/* Lote activo */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">

        {/* ── Col izquierda: parámetros ── */}
        <div className="space-y-4">

          {/* Datos del lote */}
          <div className="bg-white rounded-3xl p-5 space-y-4 border border-[#E6EBE5]">
            <div className="flex items-center gap-3">
              <input value={lote.nombre}
                onChange={e => setL(loteActivo, "nombre")(e.target.value)}
                className="font-black text-slate-800 text-base bg-transparent border-b-2 border-dashed border-slate-200 focus:outline-none focus:border-blue-400 flex-1"/>
              <div className="flex gap-1">
                {[["machos","♂ Machos","blue"],["hembras","♀ Hembras","rose"]].map(([v,lb,c]) => (
                  <button key={v} onClick={() => setL(loteActivo, "categoria")(v)}
                    className={`text-xs px-3 py-1.5 rounded-xl font-black transition-all ${lote.categoria === v ? `bg-${c}-600 text-white` : "bg-slate-100 text-slate-500"}`}>
                    {lb}
                  </button>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <EF label="Cabezas" value={lote.cabezas} onChange={setL(loteActivo,"cabezas")} step={1} minVal={1}/>
              <EF label="Peso entrada" value={lote.pesoEntradaKg} onChange={setL(loteActivo,"pesoEntradaKg")} step={5} suffix=" kg"/>
              <EF label="Precio compra" value={lote.precioCompraKg} onChange={setL(loteActivo,"precioCompraKg")} step={50} prefix="$" suffix="/kg"/>


              <div className="space-y-1">
                <span className="text-xs text-slate-500 font-semibold">Fecha de entrada</span>
                <input type="date" value={lote.fechaEntrada}
                  onChange={e => setL(loteActivo,"fechaEntrada")(e.target.value)}
                  className="w-full bg-slate-50 border-2 border-slate-200 rounded-xl px-3 py-2 text-sm font-bold text-slate-800 focus:outline-none focus:border-blue-400"/>
              </div>
              <EF label="Meses de recría" value={lote.mesesRecria} onChange={setL(loteActivo,"mesesRecria")} step={1} suffix=" m" minVal={1}
                hint={`Sale: ${calc.fechaSalidaStr}`}/>
            </div>


          </div>

          {/* Costos con on/off */}
          <div className="bg-white rounded-3xl p-5 space-y-4 border border-[#E6EBE5]">
            <p className="text-xs font-black uppercase tracking-widest text-slate-500">💰 Gastos comerciales</p>
            <div className="space-y-3">
              {[
                { key:"fleteEntrada",  label:"Flete entrada",    suffix:"$/cab",   step:500,  isOn: lote.fleteEntradaOn  ?? true  },
                { key:"comisionCompra",label:"Comisión compra",  suffix:"%",       step:0.5,  isOn: lote.comisionCompraOn ?? true  },
                { key:"sanidad",       label:"Sanidad / vacunas",suffix:"$/cab",   step:500,  isOn: lote.sanidadOn       ?? true  },
                { key:"suplementoMes", label:"Suplemento/mes",   suffix:"$/cab/m", step:500,  isOn: lote.suplementoMesOn ?? false,
                  hint: lote.suplementoMesOn !== false ? `Total: ${fmtM(lote.suplementoMes * lote.mesesRecria * lote.cabezas)}` : "" },
                { key:"pastajeMes",    label:"Pastaje/mes",      suffix:"$/cab/m", step:500,  isOn: lote.pastajeMesOn    ?? false,
                  hint: "0 si es campo propio" },
                { key:"fleteSalida",   label:"Flete salida",     suffix:"$/cab",   step:500,  isOn: lote.fleteSalidaOn   ?? true  },
                { key:"comisionVenta", label:"Comisión venta",   suffix:"%",       step:0.5,  isOn: lote.comisionVentaOn ?? true  },
              ].map(({ key, label, suffix: sfx, step, isOn, hint }) => (
                <div key={key} className={`flex items-center gap-3 p-2.5 rounded-2xl transition-all ${isOn ? "bg-slate-50" : "bg-white"}`}>
                  {/* Toggle */}
                  <button onClick={() => setL(loteActivo, key + "On")(!isOn)}
                    className={`w-11 h-6 rounded-full transition-all shrink-0 relative ${isOn ? "bg-blue-500" : "bg-slate-200"}`}>
                    <span className={`absolute top-0.5 w-5 h-5 bg-white rounded-full shadow transition-all ${isOn ? "left-5" : "left-0.5"}`}/>
                  </button>
                  {/* Field */}
                  <div className="flex-1">
                    <EF label={label} value={lote[key]} onChange={setL(loteActivo, key)}
                      step={step} suffix={` ${sfx}`} minVal={0} hint={hint || ""} disabled={!isOn}/>
                  </div>
                  {/* Monto activo */}
                  {isOn && (
                    <div className="text-right shrink-0 min-w-[72px]">
                      <p className="text-xs font-black text-blue-700">
                        {sfx === "%" 
                          ? fmtM(lote[key] / 100 * lote.precioCompraKg * lote.pesoEntradaKg * lote.cabezas)
                          : sfx === "$/cab/m"
                          ? fmtM(lote[key] * lote.cabezas * lote.mesesRecria)
                          : fmtM(lote[key] * lote.cabezas)}
                      </p>
                      <p className="text-xs text-slate-400">total</p>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>


        </div>

        {/* ── Col derecha: resultado ── */}
        <div className="space-y-4">

          {/* Costo total */}
          <div className="rounded-3xl p-5 space-y-3 relative overflow-hidden" style={{ background: "linear-gradient(150deg,#163D44,#0F2E34)" }}>
            <div className="absolute rounded-full" style={{ top:-30, right:-20, width:150, height:150, background:"rgba(70,194,102,.14)" }} />
            <p className="text-xs font-black uppercase tracking-widest relative" style={{ color:"#9FC4C2" }}>Inversión total — {lote.nombre}</p>
            <div className="flex items-end justify-between relative">
              <div>
                <p className="text-4xl font-black text-white" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif" }}>{fmtM(calc.costoTotal)}</p>
                <p className="text-sm mt-0.5" style={{ color:"#BCD2D2" }}>{fmtM(Math.round(calc.costoTotal/lote.cabezas))}/cab</p>
              </div>
              <div className="text-right">
                <p className="text-2xl font-black text-white" style={{ fontFamily:"'Space Grotesk','Plus Jakarta Sans',sans-serif" }}>{usd(calc.costoTotal)}</p>
                <p className="text-xs" style={{ color:"#9FC4C2" }}>en dólares</p>
              </div>
            </div>
            <div className="grid grid-cols-3 gap-2">
              {[
                ["Costo compra", fmtM(calc.costoCompra)],
                ["Costo kg ganado", `$${fmt(calc.eficienciaKg)}`],
                ["Sale estimado", calc.fechaSalidaStr],
              ].map(([l,v]) => (
                <div key={l} className="p-2 text-center" style={{ borderRadius: 12, background: "rgba(255,255,255,0.12)" }}>
                  <p className="text-xs text-white/70">{l}</p>
                  <p className="font-black text-white text-sm">{v}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Panel inflación */}
          <div className="bg-orange-50 border-2 border-orange-200 rounded-3xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-black uppercase tracking-widest text-orange-700">📈 Inflación — precio mínimo de venta</p>
              <button onClick={() => setInflacionSim(inflacionSim !== null ? null : inflacionBase)}
                className="text-xs text-orange-600 border border-orange-300 px-2.5 py-1 rounded-xl hover:bg-orange-100 transition-all">
                {inflacionSim !== null ? "Usar global" : "Personalizar"}
              </button>
            </div>

            {/* Slider inflación */}
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <button onClick={() => setInflacionSim(Math.max(0, Math.round((inflacion - 0.5) * 10) / 10))}
                  className="w-7 h-7 rounded-lg bg-orange-600 text-white font-black text-xs flex items-center justify-center active:scale-95">−</button>
                <input type="range" min="0" max="15" step="0.5" value={inflacion}
                  onChange={e => setInflacionSim(parseFloat(e.target.value))}
                  className="flex-1 accent-orange-500"/>
                <button onClick={() => setInflacionSim(Math.min(15, Math.round((inflacion + 0.5) * 10) / 10))}
                  className="w-7 h-7 rounded-lg bg-orange-600 text-white font-black text-xs flex items-center justify-center active:scale-95">+</button>
                <span className="font-mono font-black text-orange-800 text-lg w-16 text-right">{inflacion}%/m</span>
              </div>
              <div className="flex justify-between text-xs text-orange-600">
                <span>Entrada: <b>{new Date(lote.fechaEntrada).toLocaleDateString("es-AR", {month:"short", year:"numeric"})}</b></span>
                <span>Salida: <b>{calc.fechaSalidaStr}</b></span>
                <span>Acumulada: <b>{calc.inflAcumPct}%</b></span>
              </div>
            </div>

            {/* Precios mínimos */}
            <div className="grid grid-cols-2 gap-3">
              <div className="bg-white border-2 border-orange-200 rounded-2xl p-3 text-center">
                <p className="text-xs font-black text-orange-600 uppercase tracking-widest mb-1">🌿 Invernada</p>
                <p className="text-xs text-slate-400">{calc.pesoSalida} kg/cab</p>
                <p className="text-2xl font-black text-orange-800">${fmt(calc.precioMinInvernada)}</p>
                <p className="text-xs text-orange-600 font-semibold">/kg vivo</p>
                <p className="text-xs text-slate-400 mt-1">{fmtM(calc.precioMinInvernada * calc.pesoSalida * lote.cabezas)} total</p>
              </div>
              <div className="bg-white border-2 border-amber-200 rounded-2xl p-3 text-center">
                <p className="text-xs font-black text-amber-600 uppercase tracking-widest mb-1">🏭 Gordo (~{lote.diasFeedlot ?? 60}d)</p>
                <p className="text-xs text-slate-400">{calc.pesoGordo} kg/cab est.</p>
                <p className="text-2xl font-black text-amber-800">${fmt(calc.precioMinGordo)}</p>
                <p className="text-xs text-amber-600 font-semibold">/kg vivo</p>
                <p className="text-xs text-slate-400 mt-1">{fmtM(calc.precioMinGordo * calc.pesoGordo * lote.cabezas)} total</p>
              </div>
            </div>

            <p className="text-xs text-orange-500 italic text-center">
              Precios para recuperar la inversión total ajustada por inflación {inflacion}%/mes
            </p>
          </div>

          {/* Desglose de costos */}
          <div className="bg-white rounded-3xl p-5 space-y-3 border border-[#E6EBE5]">
            <p className="text-xs font-black uppercase tracking-widest text-slate-500">Desglose</p>
            <table className="w-full text-xs">
              <tbody>
                {[
                  ["Compra terneros",  calc.costoCompra, "text-slate-700"],
                  ["Flete entrada",    calc.costoFleteEntrada, "text-slate-600"],
                  ["Comisión compra",  calc.costoComisionC, "text-slate-600"],
                  ["Sanidad",          calc.costoSanidad, "text-slate-600"],
                  ["Suplemento total", calc.costoSuplemento, "text-slate-600"],
                  lote.pastajeMes > 0 ? ["Pastaje total", calc.costoPastaje, "text-slate-600"] : null,
                  lote.modalidadVenta === "feedlot" ? ["Feedlot total", calc.costoFeedlot, "text-amber-600"] : null,
                  ["Flete salida",     calc.costoFleteSalida, "text-slate-600"],
                  ["Comisión venta",   calc.costoComisionV, "text-slate-600"],
                ].filter(Boolean).map(([l,v,c]) => (
                  <tr key={l} className="border-b border-slate-50">
                    <td className="py-1.5 text-slate-500">{l}</td>
                    <td className={`text-right py-1.5 font-mono font-bold ${c}`}>{fmtM(v)}</td>
                  </tr>
                ))}
                <tr className="border-t-2 border-slate-200">
                  <td className="py-2 font-black text-slate-700">Costo total</td>
                  <td className="text-right py-2 font-mono font-black text-slate-800">{fmtM(calc.costoTotal)}</td>
                </tr>
                <tr className="border-t-2 border-slate-300 bg-slate-50">
                  <td className="py-2 font-black text-slate-800">COSTO TOTAL</td>
                  <td className="text-right py-2 font-mono font-black text-slate-800 text-lg">{fmtM(calc.costoTotal)}</td>
                </tr>
                <tr>
                  <td className="py-1.5 text-slate-400 text-xs">En dólares</td>
                  <td className="text-right py-1.5 font-mono text-slate-500">{usd(calc.costoTotal)}</td>
                </tr>
              </tbody>
            </table>
          </div>

          {/* Botón agregar al campo */}
          <button
            onClick={() => {
              if (lote.categoria === "machos") {
                onAgregarAlCampo({ categoria: "terneros-compra-machos", cantidad: lote.cabezas });
              } else {
                onAgregarAlCampo({ categoria: "terneros-compra-hembras", cantidad: lote.cabezas });
              }
              onToast && onToast(`✅ ${lote.cabezas} ${lote.nombre} agregados a Recría en Mi Campo`, "success");
            }}
            className="w-full flex items-center justify-center gap-2 bg-gradient-to-r from-blue-500 to-indigo-500 hover:from-blue-600 hover:to-indigo-600 text-white font-black text-sm px-5 py-4 rounded-2xl shadow-md transition-all active:scale-95 group">
            <RefreshCw size={16} className="group-hover:rotate-180 transition-transform duration-500"/>
            Cargar {lote.cabezas} {lote.categoria === "machos" ? "♂" : "♀"} {lote.nombre} → Mi Campo (Recría)
          </button>

          {/* Resumen todos los lotes */}
          {lotes.length > 1 && (
            <div className="bg-slate-50 border-2 border-slate-200 rounded-3xl p-4 space-y-3">
              <p className="text-xs font-black uppercase tracking-widest text-slate-500">📋 Resumen todos los lotes</p>
              <table className="w-full text-sm">
                <thead><tr className="border-b border-slate-200">
                  {["Lote","Cab","Inversión","USD"].map(h => (
                    <th key={h} className={`py-1.5 text-xs font-black text-slate-400 uppercase ${h==="Lote"?"text-left":"text-right"}`}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {lotes.map((l, i) => {
                    const c = calcLote(l);
                    return (
                      <tr key={l.id} className={`border-b border-slate-100 cursor-pointer hover:bg-white transition-colors ${i === loteActivo ? "bg-white font-bold" : ""}`}
                        onClick={() => setLoteActivo(i)}>
                        <td className="py-2 text-slate-700">{l.categoria==="machos"?"♂":"♀"} {l.nombre}</td>
                        <td className="text-right py-2 font-mono text-slate-600">{l.cabezas}</td>
                        <td className="text-right py-2 font-mono font-bold text-slate-700">{fmtM(c.costoTotal)}</td>
                        <td className="text-right py-2 font-mono text-slate-500">{usd(c.costoTotal)}</td>
                      </tr>
                    );
                  })}
                  <tr className="border-t-2 border-slate-300 bg-white">
                    <td className="py-2.5 font-black text-slate-800">TOTAL</td>
                    <td className="text-right py-2.5 font-mono font-black text-slate-800">{totales.cabezas}</td>
                    <td className="text-right py-2.5 font-mono font-black text-slate-800 text-lg">{fmtM(totales.costoTotal)}</td>
                    <td className="text-right py-2.5 font-mono font-black text-slate-500">{usd(totales.costoTotal)}</td>
                  </tr>
                </tbody>
              </table>

              {/* Botón cargar todos */}
              <button
                onClick={() => {
                  lotes.forEach(l => {
                    onAgregarAlCampo({ categoria: l.categoria === "machos" ? "terneros-compra-machos" : "terneros-compra-hembras", cantidad: l.cabezas });
                  });
                  onToast && onToast(`✅ ${totales.cabezas} terneros de ${lotes.length} lotes agregados a Recría`, "success");
                }}
                className="w-full bg-slate-800 hover:bg-slate-700 text-white font-black text-sm px-4 py-3 rounded-xl transition-all active:scale-95">
                Cargar todos los lotes → Mi Campo
              </button>
            </div>
          )}
        </div>

      {/* Plan de pago diferido — sobre la compra de los terneros */}
      <PlanPago montoTotal={calc.costoCompra} inflacionMensual={inflacion} color="amber" />

      {/* Asesor IA — Compra Recría */}
      <AsesorIA
        color="amber"
        titulo="Análisis de la compra de recría"
        placeholder="Ej: ¿Conviene esta compra? ¿A qué precio mínimo tengo que vender? ¿Qué riesgos tengo?"
        contexto={(() => {
          const l = lotes[loteActivo] || lotes[0];
          if (!l) return "Sin datos de lote cargados";
          const c = calcLote(l);
          return [
            `Lote: ${l.nombre} | ${l.categoria === "machos" ? "Machos ♂" : "Hembras ♀"} | ${l.cabezas} cab`,
            `Peso ingreso: ${l.pesoIngreso} kg/cab | Precio compra: $${Number(l.precioCompraKg).toLocaleString("es-AR")}/kg`,
            `Inversión total: $${Math.round(c.costoTotal).toLocaleString("es-AR")}`,
            `Modalidad: ${l.modalidadVenta === "feedlot" ? "Feedlot" : "Invernada"} | Días feedlot: ${l.diasFeedlot ?? 60}`,
            `Precio venta estimado: $${Number(l.precioVentaKg).toLocaleString("es-AR")}/kg`,
            `Margen estimado: $${Math.round(c.margen).toLocaleString("es-AR")}`,
            `Precio mínimo invernada: $${Math.round(c.precioMinInvernada)}/kg`,
            `Precio mínimo gordo: $${Math.round(c.precioMinGordo)}/kg`,
          ].join("\n");
        })()}
      />

      {/* Guardar simulación */}
      <div className="flex flex-wrap items-center justify-end gap-3 pt-2">
        <BotonExportarPDF color="amber"
          titulo="Compra de Recría — Análisis de Inversión"
          subtitulo={`${lotes.length} lote(s) · ${totales.cabezas} cab · Inversión ${fmtM(totales.costoTotal)}`}
          secciones={(() => {
            const c = calcLote(lotes[loteActivo]);
            const l = lotes[loteActivo];
            return [
              { grupo: "Resumen de todos los lotes" },
              { label: "Lotes simulados", value: `${lotes.length} lote(s)` },
              { label: "Total cabezas", value: `${totales.cabezas} cab` },
              { label: "Inversión total", value: fmtM(totales.costoTotal), destacado: true, color: "#b45309" },
              { label: "Inversión total (USD)", value: usd(totales.costoTotal) },

              { grupo: "Detalle por lote" },
              ...lotes.map(lt => {
                const cl = calcLote(lt);
                return { label: `${lt.categoria==="machos"?"♂":"♀"} ${lt.nombre} (${lt.cabezas} cab)`, value: fmtM(cl.costoTotal) };
              }),

              { grupo: `Lote activo: ${l.nombre}` },
              { label: "Categoría", value: l.categoria === "machos" ? "Machos ♂" : "Hembras ♀" },
              { label: "Cabezas", value: `${fmt(l.cabezas)} cab` },
              { label: "Peso ingreso", value: `${fmt(l.pesoIngreso)} kg/cab` },
              { label: "Precio compra", value: `$${fmt(l.precioCompraKg)}/kg` },
              { label: "Peso salida estimado", value: `${fmt(c.pesoSalida, 0)} kg` },
              { label: "Kg ganados/cab", value: `${fmt(c.kgGanados, 0)} kg` },

              { grupo: "Desglose de costos (lote activo)" },
              { label: "Compra terneros", value: fmtM(c.costoCompra) },
              { label: "Flete entrada", value: fmtM(c.costoFleteEntrada) },
              { label: "Comisión compra", value: fmtM(c.costoComisionC) },
              { label: "Sanidad", value: fmtM(c.costoSanidad) },
              { label: "Suplemento", value: fmtM(c.costoSuplemento) },
              { label: "Pastaje", value: fmtM(c.costoPastaje) },
              { label: "Feedlot", value: fmtM(c.costoFeedlot) },
              { label: "Flete salida", value: fmtM(c.costoFleteSalida) },
              { label: "Comisión venta", value: fmtM(c.costoComisionV) },
              { label: "Costo total", value: fmtM(c.costoTotal), destacado: true, color: "#b45309" },

              { grupo: "Resultado (lote activo)" },
              { label: "Ingreso por venta", value: fmtM(c.ingresoVenta) },
              { label: "Margen estimado", value: fmtM(c.margen), destacado: true, color: c.margen >= 0 ? "#065f46" : "#dc2626" },
              { label: "Margen/cabeza", value: fmtM(c.margenPorCab) },
              { label: "ROI", value: `${fmt(c.roi, 1)}%` },
              { label: "Precio venta de equilibrio", value: `$${fmt(c.peqKg)}/kg` },
              { label: "Precio mín. invernada", value: `$${fmt(c.precioMinInvernada)}/kg` },
              { label: "Precio mín. gordo", value: `$${fmt(c.precioMinGordo)}/kg` },
              { label: "Inflación acumulada", value: `${fmt(c.inflAcumPct, 1)}%` },
            ];
          })()}
        />
        <BotonGuardarSim color="amber"
          onGuardar={() => onGuardar && onGuardar({
            tipo: "compra-recria",
            label: `Compra recría — ${totales.cabezas} cab / ${fmtM(totales.costoTotal)}`,
            lotes: lotes.map(l => ({ ...l, calc: calcLote(l) })),
            totales,
            fecha: new Date().toISOString(),
          })}
        />
      </div>
      </div>
    </div>
  );
}

// ── Input especial para precio novillo: tipeo libre + botones long-press ────
function PrecioNovInput({ value, onChange }) {
  const [str, setStr] = useState(null); // null = mostrar prop, string = tipeo en curso

  const handleChange = (e) => setStr(e.target.value);
  const handleBlur = () => {
    const n = parseInt((str ?? "").replace(/\D/g, ""), 10);
    if (!isNaN(n) && n > 0) onChange(n);
    setStr(null);
  };
  const handleFocus = (e) => { setStr(String(value)); e.target.select(); };

  const step = 50;
  const incFn = useCallback(() => onChange(Math.round((value + step) / step) * step), [onChange, value]);
  const decFn = useCallback(() => onChange(Math.max(0, Math.round((value - step) / step) * step)), [onChange, value]);
  const incLP = useLongPress(incFn, 80);
  const decLP = useLongPress(decFn, 80);

  return (
    <div className="flex items-stretch gap-0 rounded-2xl border-2 border-slate-200 overflow-hidden shadow-sm">
      <button {...decLP}
        className="w-12 bg-slate-800 hover:bg-slate-900 text-white font-black text-xl flex items-center justify-center shrink-0 active:bg-slate-700 transition-colors touch-manipulation select-none">
        −
      </button>
      <div className="flex-1 relative">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-400 pointer-events-none font-bold">$</span>
        <input
          type="text"
          inputMode="numeric"
          value={str !== null ? str : value.toLocaleString("es-AR")}
          onChange={handleChange}
          onBlur={handleBlur}
          onFocus={handleFocus}
          className="w-full h-full py-3 pl-7 pr-10 text-center font-mono font-black text-lg text-slate-800 focus:outline-none bg-white"
          style={{ border: "none" }}
        />
        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400 pointer-events-none">/kg</span>
      </div>
      <button {...incLP}
        className="w-12 bg-slate-800 hover:bg-slate-900 text-white font-black text-xl flex items-center justify-center shrink-0 active:bg-slate-700 transition-colors touch-manipulation select-none">
        +
      </button>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// MÓDULO: PASTAJE — Gestión de animales de terceros
// ═══════════════════════════════════════════════════════════════════════════
// Componente para sincronizar descartes a terminación
function SyncDescartesBtn({ criaDatos, setCriaActiva, setTermActiva, onToast }) {
  const [confirm, setConfirm] = React.useState(false);
  const vacaCut    = criaDatos.vacaCut    ?? 0;
  const vaqRechazo = criaDatos.vaqRechazo ?? 0;
  if (!confirm) return (
    <button onClick={() => setConfirm(true)}
      className="w-full py-2.5 rounded-2xl border-2 border-dashed border-amber-400 text-amber-700 font-black text-xs hover:bg-amber-50 transition-all flex items-center justify-center gap-2">
      🔄 Transferir descartes a Terminación
    </button>
  );
  return (
    <div className="bg-amber-50 border-2 border-amber-300 rounded-2xl p-4 space-y-3">
      <p className="text-xs font-black text-amber-800">⚠️ Autorizar transferencia a Terminación</p>
      <div className="space-y-1 text-xs text-amber-700">
        {vacaCut > 0    && <p>• {vacaCut} Vaca CUT → <b>Vaca Engorde</b></p>}
        {vaqRechazo > 0 && <p>• {vaqRechazo} Vaq Rechazo → <b>Vaq Engorde</b></p>}
        <p className="text-amber-600 italic">Los animales se mantienen en tu campo — solo cambia su categoría contable.</p>
      </div>
      <div className="flex gap-2">
        <button onClick={() => {
          setTermActiva(p => ({ ...p, vacaEngorde: (p.vacaEngorde??0) + vacaCut, vaqEngorde: (p.vaqEngorde??0) + vaqRechazo }));
          setCriaActiva(p => ({ ...p, vacaCut: 0, vaqRechazo: 0 }));
          setConfirm(false);
          onToast("✅ Descartes transferidos a Terminación", "success");
        }} className="flex-1 py-2 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-black transition-all active:scale-95">
          Confirmar transferencia
        </button>
        <button onClick={() => setConfirm(false)}
          className="flex-1 py-2 rounded-xl bg-slate-100 text-slate-600 text-xs font-black transition-all active:scale-95">
          Cancelar
        </button>
      </div>
    </div>
  );
}

// Componente para destete parcial
function DesteteParcialBtn({ ternerosNoDestetados, pctMachos, onDestetar, machosAlPie, hembrasAlPie }) {
  const pctM = pctMachos ?? 50;
  const [machos,  setMachos]  = React.useState(0);
  const [hembras, setHembras] = React.useState(0);
  const [open, setOpen] = React.useState(false);
  const total = (parseInt(machos)||0) + (parseInt(hembras)||0);

  const handleOpen = () => {
    // Pre-fill con la división real M/H del al pie (si existe), o proyección por % machos
    if (machosAlPie != null || hembrasAlPie != null) {
      setMachos(machosAlPie ?? 0);
      setHembras(hembrasAlPie ?? 0);
    } else {
      const tot = ternerosNoDestetados > 0 ? ternerosNoDestetados : 0;
      setMachos(Math.round(tot * pctM / 100));
      setHembras(tot - Math.round(tot * pctM / 100));
    }
    setOpen(true);
  };

  if (!open) return (
    <button onClick={handleOpen}
      className="w-full py-2.5 rounded-2xl bg-emerald-500 hover:bg-emerald-600 text-white text-sm font-black transition-all active:scale-95 flex items-center justify-center gap-2">
      🐄 Registrar destete
    </button>
  );

  return (
    <div className="bg-emerald-50 border-2 border-emerald-200 rounded-2xl p-4 space-y-4">
      <p className="text-xs font-black text-emerald-700 uppercase tracking-widest">Registrar destete</p>

      <div className="grid grid-cols-2 gap-3">
        {/* Machos */}
        <div className="bg-blue-50 border-2 border-blue-200 rounded-2xl p-3 space-y-2">
          <p className="text-xs font-black text-blue-700">♂ Machos</p>
          <div className="flex items-center gap-2">
            <button onClick={() => setMachos(m => Math.max(0, (parseInt(m)||0) - 1))}
              className="w-8 h-8 rounded-lg bg-blue-600 text-white font-black text-sm flex items-center justify-center active:scale-95">−</button>
            <input
              type="number" min="0"
              value={machos}
              onChange={e => setMachos(e.target.value)}
              className="flex-1 text-center text-xl font-black text-blue-800 bg-white border-2 border-blue-200 rounded-xl px-2 py-1 focus:outline-none focus:border-blue-400"
            />
            <button onClick={() => setMachos(m => (parseInt(m)||0) + 1)}
              className="w-8 h-8 rounded-lg bg-blue-600 text-white font-black text-sm flex items-center justify-center active:scale-95">+</button>
          </div>
          <p className="text-xs text-blue-500 text-center">→ recría</p>
        </div>

        {/* Hembras */}
        <div className="bg-rose-50 border-2 border-rose-200 rounded-2xl p-3 space-y-2">
          <p className="text-xs font-black text-rose-700">♀ Hembras</p>
          <div className="flex items-center gap-2">
            <button onClick={() => setHembras(h => Math.max(0, (parseInt(h)||0) - 1))}
              className="w-8 h-8 rounded-lg bg-rose-500 text-white font-black text-sm flex items-center justify-center active:scale-95">−</button>
            <input
              type="number" min="0"
              value={hembras}
              onChange={e => setHembras(e.target.value)}
              className="flex-1 text-center text-xl font-black text-rose-800 bg-white border-2 border-rose-200 rounded-xl px-2 py-1 focus:outline-none focus:border-rose-400"
            />
            <button onClick={() => setHembras(h => (parseInt(h)||0) + 1)}
              className="w-8 h-8 rounded-lg bg-rose-500 text-white font-black text-sm flex items-center justify-center active:scale-95">+</button>
          </div>
          <p className="text-xs text-rose-500 text-center">→ reposición / venta</p>
        </div>
      </div>

      {/* Total */}
      <div className={"rounded-xl px-3 py-2 text-center " + (total > 0 ? "bg-emerald-100" : "bg-slate-100")}>
        <span className="text-sm font-black text-slate-700">Total: {total} terneros</span>
        {ternerosNoDestetados > 0 && total !== ternerosNoDestetados && (
          <span className="text-xs text-amber-600 ml-2">(al pie: {ternerosNoDestetados})</span>
        )}
      </div>

      <div className="flex gap-2">
        <button
          onClick={() => {
            const m = parseInt(machos)||0;
            const h = parseInt(hembras)||0;
            if (m + h < 1) return;
            onDestetar(m + h, m, h);
            setOpen(false);
          }}
          disabled={total < 1}
          className="flex-1 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 disabled:bg-slate-200 disabled:text-slate-400 text-white text-sm font-black transition-all active:scale-95">
          ✓ Confirmar destete
        </button>
        <button onClick={() => setOpen(false)}
          className="px-4 py-2 rounded-xl bg-slate-100 text-slate-600 text-sm font-black active:scale-95">✕</button>
      </div>
    </div>
  );
}
// Motivo de salida de animales de pastaje → texto para el comprobante
function etiquetaMotivo(m) {
  const M = { venta: "Venta", traslado: "Traslado", mortandad: "Muerte", muerte: "Muerte", descarte: "Descarte", retiro: "Retiro del dueño", otro: "Salida" };
  return M[m] || "Salida";
}
// Grupo de cobro del pastaje: 3 categorías generales elegibles a mano por tropa.
const GRUPO_COBRO_LABEL = { vacas: "Vacas", jovenes: "Terneros/as", toros: "Toros" };
const GRUPO_COBRO_EMOJI = { vacas: "🐄", jovenes: "🐃", toros: "🐂" };
function grupoCobroDe(o) {
  if (o && o.grupoCobro) return o.grupoCobro;
  const c = o && o.cat;
  if (c === "toros") return "toros";
  if (c === "vacas") return "vacas";
  return "jovenes";
}
// En pastaje: una tropa con suplemento activo se trata como categoría joven (ternera/ternero) que engorda.
function tropaTieneSuplemento(t) {
  return !!(t && t.suplemento && t.suplemento.activo && t.suplemento.precioPorKg > 0);
}
function tropaGanaPeso(t) {
  return t.cat === "terneras" || t.cat === "terneros" || t.cat === "recria" || t.cat === "vaquillonas" || tropaTieneSuplemento(t);
}
function TropaEditorFields({ tropa, onSave, cats }) {
  const defaultPeso = parseFloat(tropa.pesoEntradaKg ?? (tropa.cat === "terneras" || tropa.cat === "terneros" ? 180 : tropa.cat === "recria" ? 200 : 380)) || 0;
  const defaultGdp  = parseFloat(tropa.gdpEstimado  ?? (tropa.cat === "terneras" || tropa.cat === "terneros" ? 0.6  : tropa.cat === "recria" ? 0.5  : 0))   || 0;
  const [peso, setPeso] = React.useState(defaultPeso);
  const [gdp,  setGdp]  = React.useState(defaultGdp);
  const isGainCat = tropaGanaPeso(tropa);
  const savePeso = (e) => { e.stopPropagation(); const v = parseFloat(peso); if (v > 0) onSave({ pesoEntradaKg: v }); };
  const saveGdp  = (e) => { e.stopPropagation(); const v = parseFloat(gdp);  if (v >= 0) onSave({ gdpEstimado: v }); };
  return (
    <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-100" onClick={e => e.stopPropagation()}>
      <div className="col-span-2">
        <p className="text-xs text-slate-500 font-bold mb-1">🏷️ Categoría</p>
        <select value={tropa.cat} onClick={e => e.stopPropagation()} onChange={e => { e.stopPropagation(); onSave({ cat: e.target.value }); }}
          className="w-full text-sm font-black text-slate-800 bg-white border border-slate-200 rounded-lg px-2 py-1.5 focus:outline-none">
          {(cats || []).map(c => <option key={c.id} value={c.id}>{c.emoji} {c.label}</option>)}
        </select>
      </div>
      <div className="col-span-2">
        <p className="text-xs text-slate-500 font-bold mb-1">💰 Grupo de cobro</p>
        <div className="flex gap-1.5">
          {["vacas", "jovenes", "toros"].map(g => {
            const activo = grupoCobroDe(tropa) === g;
            return (
              <button key={g} onClick={e => { e.stopPropagation(); onSave({ grupoCobro: g }); }}
                className="flex-1 py-1.5 rounded-lg text-xs font-black transition-all"
                style={activo ? { background: "#163D44", color: "#fff" } : { background: "#fff", border: "1px solid #C9D6CC", color: "#5A6B6E" }}>
                {GRUPO_COBRO_EMOJI[g]} {GRUPO_COBRO_LABEL[g]}
              </button>
            );
          })}
        </div>
      </div>
      <div className="bg-emerald-50 rounded-xl px-3 py-2">
        <p className="text-xs text-slate-500 font-bold mb-1">⚖️ Peso entrada (kg)</p>
        <input
          type="number" min="30" step="5"
          value={peso}
          onChange={e => setPeso(e.target.value)}
          onBlur={savePeso}
          onClick={e => e.stopPropagation()}
          className="w-full text-sm font-black text-emerald-800 bg-white border border-emerald-200 rounded-lg px-2 py-1 focus:outline-none focus:border-emerald-400"
        />
      </div>
      <div className="bg-violet-50 rounded-xl px-3 py-2">
        <p className="text-xs text-slate-500 font-bold mb-1">📈 GDP (kg/día)</p>
        <input
          type="number" min="0" step="0.05"
          value={gdp}
          onChange={e => setGdp(e.target.value)}
          onBlur={saveGdp}
          onClick={e => e.stopPropagation()}
          className="w-full text-sm font-black text-violet-800 bg-white border border-violet-200 rounded-lg px-2 py-1 focus:outline-none focus:border-violet-400"
        />
        <p className="text-xs text-slate-400 mt-1">{!isGainCat ? "0 = peso estable" : tropa.cat === "recria" ? "típico 0.5" : "típico 0.6"}</p>
      </div>
      {tropa.ultimoCobro && (
        <div className="col-span-2 flex items-center justify-between gap-2 px-3 py-2" style={{ borderRadius: 12, background: "#FCF6E3", border: "1px solid #EAD79A" }} onClick={e => e.stopPropagation()}>
          <div>
            <p className="text-xs font-bold" style={{ color: "#8A6D12" }}>🧾 Último cobro: {tropa.ultimoCobro}</p>
            <p className="text-[10px]" style={{ color: "#9A7B1A" }}>El devengado por cobrar cuenta desde esta fecha</p>
          </div>
          <button onClick={(e) => { e.stopPropagation(); if (window.confirm("¿Borrar el último cobro de esta tropa?\n\nEl devengado (kg por cobrar) se va a recalcular desde el ingreso (" + (tropa.fechaIngreso || "-") + "). Usalo si un cobro se anuló o se perdió y necesitás recuperar los kg.")) onSave({ ultimoCobro: null }); }}
            className="text-[11px] font-black px-2.5 py-1.5 rounded-lg shrink-0" style={{ background: "#fff", border: "1px solid #EAD79A", color: "#8A6D12" }}>
            ↩ Borrar
          </button>
        </div>
      )}
    </div>
  );
}

function PastajeCampo({ pastaje, setPastaje, precioNovillo = 2800, stockPropio, onToast, anoGanadero }) {
  const [vista, setVista] = useState("tropas");
  const [modal, setModal] = useState(null);
  const [tropaEgreso, setTropaEgreso] = useState(null);
  const [tropaSuplemento, setTropaSuplemento] = useState(null);
  const [confirmDelete, setConfirmDelete] = useState(null);
  const [confirmDeleteProp, setConfirmDeleteProp] = useState(null); // id del propietario a eliminar
  const [propSelec, setPropSelec] = useState(null); // elevado aquí para sobrevivir re-renders

  // ── Todo el estado de pastaje vive aquí, NUNCA sube al padre durante edición ──
  const [localPastaje, setLocalPastaje] = React.useState(() => pastaje ?? {});
  const localPastajeRef = React.useRef(localPastaje);

  // Sync DOWN from parent only on first mount
  React.useEffect(() => {
    setLocalPastaje(pastaje ?? {});
    localPastajeRef.current = pastaje ?? {};
  }, []); // eslint-disable-line

  // Update local Y propagar al store de inmediato (gemelo digital: nada se pierde).
  // El auto-guardado del store (debounce 2s) toma cada cambio; el botón Guardar
  // sigue forzando un guardado inmediato a la nube.
  const updateLocal = React.useCallback((patch) => {
    const next = { ...localPastajeRef.current, ...patch };
    localPastajeRef.current = next;
    setLocalPastaje(next);
    setPastaje(next);
  }, [setPastaje]);

  // Sync al padre — botón Guardar fuerza guardado inmediato a la nube
  const syncToParent = React.useCallback(() => {
    setPastaje(localPastajeRef.current);
    const email = vacaStore.getState().__userEmail;
    if (email) guardarEstado(email).catch(console.error);
    onToast && onToast("💾 Pastaje guardado", "success");
  }, [setPastaje, onToast]);

  // Red de seguridad: persistir también al desmontar (solo una vez)
  React.useEffect(() => {
    return () => { setPastaje(localPastajeRef.current); };
  }, []); // eslint-disable-line

  const precioNov    = localPastaje?.precioNov ?? precioNovillo;
  const setPrecioNov = (v) => updateLocal({ precioNov: v });

  // ── Estados de VistaCobros ────────────────────────────────────────────────
  const hoy = hoyLocalISO();
  const [modoCobro,    setModoCobro]    = useState("semestral");
  const [fechaHasta,   setFechaHasta]   = useState(hoy);
  const [showLiquidar, setShowLiquidar] = useState(false);
  const [expandPag,    setExpandPag]    = useState(false);
  const [expandId,     setExpandId]     = useState(null);
  const [propCobro,    setPropCobro]    = useState(null);
  const [pagoCtx,      setPagoCtx]      = useState(null);  // modal de pago: { modo: "cobro"|"anticipo", cobroId?, propietarioId }
  const [aplicarSaldo, setAplicarSaldo] = useState(true);  // descontar el saldo a cuenta en el próximo cobro

  const tropas   = localPastaje?.tropas   ?? [];
  const periodos = localPastaje?.periodos ?? [];
  const precios  = localPastaje?.precios  ?? { vacas: 6, vaquillonas: 5.5, toros: 5.5, terneras: 5.5, terneros: 5.5, recria: 5.5 };
  const terceros = localPastaje?.terceros ?? [];

  // Dueño de una tropa: su terceroId si existe como propietario; si no (huérfana), al primero.
  const dueñoDe = (t) => (t.terceroId && terceros.some(x => x.id === t.terceroId)) ? t.terceroId : terceros[0]?.id;

  const setTropas   = (fn) => updateLocal({ tropas:   typeof fn === "function" ? fn(tropas)   : fn });
  const setPeriodos = (fn) => updateLocal({ periodos: typeof fn === "function" ? fn(periodos) : fn });
  // ── Cuenta del propietario: pagos a cuenta y saldos, guardados en kg de novillo ──
  // kg > 0: a favor del cliente (pagó de más) · kg < 0: el cliente debe. Se aplica en el próximo cobro al índice de ese día.
  const movsCuentaDe = (propId) => periodos
    .filter(p => p.tipo === "cuenta" && String(p.propietarioId) === String(propId))
    .sort((a, b) => (a.fecha === b.fecha ? a.id - b.id : (a.fecha > b.fecha ? 1 : -1)));
  const saldoKgDe = (propId) => {
    const v = Math.round(movsCuentaDe(propId).reduce((s, m) => s + (m.kg || 0), 0) * 10000) / 10000;
    return Math.abs(v) < 0.005 ? 0 : v;   // residuos de redondeo = sin saldo
  };
  const fmtKg1 = (n) => (Math.round((n || 0) * 10) / 10).toLocaleString("es-AR", { maximumFractionDigits: 1 });
  const setPrecios  = (p)  => updateLocal({ precios:  { ...precios, ...p } });
  const setTerceros = (fn) => updateLocal({ terceros: typeof fn === "function" ? fn(terceros) : fn });

  const CATS = [
    { id: "vacas",    label: "Vacas",                     emoji: "🐄", color: "emerald" },
    { id: "vaquillonas", label: "Vaquillonas",            emoji: "🐄", color: "teal"    },
    { id: "toros",    label: "Toros",                      emoji: "🐂", color: "blue"    },
    { id: "terneros", label: "Terneros (machos)",           emoji: "🐃", color: "sky"     },
    { id: "terneras", label: "Terneras (hembras)",          emoji: "🐃", color: "amber"   },
    { id: "recria",   label: "Recría (novillos/terneros)", emoji: "🐑", color: "violet"  },
  ];
  const CAT_COLORS = {
    vacas:    { bg: "bg-emerald-50", border: "border-emerald-200", text: "text-emerald-800", strip: "bg-emerald-500",  dot: "#10b981" },
    vaquillonas: { bg: "bg-teal-50", border: "border-teal-200", text: "text-teal-800", strip: "bg-teal-500", dot: "#14b8a6" },
    jovenes:  { bg: "bg-sky-50",     border: "border-sky-200",     text: "text-sky-800",     strip: "bg-sky-500",      dot: "#0ea5e9" },
    toros:    { bg: "bg-sky-50",     border: "border-sky-200",     text: "text-sky-800",     strip: "bg-sky-500",      dot: "#0ea5e9" },
    terneros: { bg: "bg-sky-50",     border: "border-sky-200",     text: "text-sky-800",     strip: "bg-sky-400",      dot: "#38bdf8" },
    terneras: { bg: "bg-amber-50",   border: "border-amber-200",   text: "text-amber-800",   strip: "bg-amber-400",    dot: "#f59e0b" },
    recria:   { bg: "bg-violet-50",  border: "border-violet-200",  text: "text-violet-800",  strip: "bg-violet-500",   dot: "#8b5cf6" },
  };

  const HOY_FIJO = hoyLocalISO();

  // Completar SOLO datos faltantes (fecha de ingreso vacía o tercero sin asignar).
  // No reescribe fechas válidas ya cargadas — antes pisaba fechas recientes.
  useEffect(() => {
    if (tropas.length === 0) return;
    const necesitaFix = tropas.some(t => !t.fechaIngreso || t.terceroId == null);
    if (!necesitaFix) return;
    const tropasCorregidas = tropas.map(t => ({
      ...t,
      fechaIngreso: t.fechaIngreso || HOY_FIJO,
      terceroId: t.terceroId ?? 1,
    }));
    setTropas(() => tropasCorregidas);
  }, [tropas.length]); // solo cuando cambia la cantidad de tropas

  const necesitaCorreccion = false; // ya no necesitamos el banner manual

  const diasEntre = (desde, hasta) => {
    const parseLocal = (s) => {
      const str = s || hoy; // hoy = hoyLocalISO() — solo fecha, en hora local
      const [y, m, d] = String(str).slice(0, 10).split("-").map(Number);
      return new Date(y, m - 1, d);
    };
    const d1 = parseLocal(desde);
    const d2 = parseLocal(hasta);
    // floor: el día de corte no cuenta (igual que planilla Excel)
    return Math.max(0, Math.floor((d2 - d1) / (1000 * 60 * 60 * 24)));
  };
  const kgDevengados = (tropa, hasta) => {
    const kgMes = precios[tropa.cat] ?? 6;
    const desde = tropa.ultimoCobro || tropa.fechaIngreso;
    const hastaEf = hasta || HOY_FIJO;
    const cab = tropa.cabActual ?? tropa.cab;
    // Los que siguen en el campo: todo el período desde el corte.
    const kgQuedan = cab > 0 ? cab * kgMes * (diasEntre(desde, hasta) / 30) : 0;
    // Los que salieron dentro del período: sus días exactos (tramo guardado al egresar).
    const kgSalidos = (tropa.tramosEgreso || [])
      .filter(te => te.fecha >= desde && te.fecha <= hastaEf)
      .reduce((s, te) => s + (te.kgTramo ?? 0), 0);
    return kgQuedan + kgSalidos;
  };
  const kgTotalesHoy = tropas.reduce((s, t) => s + kgDevengados(t, null), 0);
  const kgPendientes = periodos.filter(p => p.tipo === "cobro-periodo" && p.estado === "pendiente").reduce((s, p) => s + (p.kgTotal ?? 0), 0);
  const totalCabPastaje = tropas.reduce((s, t) => s + (t.cabActual ?? t.cab), 0);

  // ── Fecha de inicio del próximo período (el ultimoCobro más antiguo) ──────
  const fechaDesdeAuto = useMemo(() => {
    if (tropas.length === 0) return hoy;
    // Usar el ultimoCobro más antiguo, o si no hay, el fechaIngreso más antiguo
    const fechas = [...tropas].map(t => t.ultimoCobro || t.fechaIngreso).filter(Boolean).sort();
    const earliest = fechas[0] || hoy;
    // Si la fecha desde coincide con hoy (no tiene sentido), usar fechaIngreso más antigua
    if (earliest >= hoy) {
      const ingresos = [...tropas].map(t => t.fechaIngreso).filter(Boolean).sort();
      return ingresos[0] || hoy;
    }
    return earliest;
  }, [tropas]);

  // Fecha hasta efectiva: derivada del modo o libre si el usuario eligió "fecha"
  const calcFechaHastaAuto = (modo, desde) => {
    const d = new Date(desde);
    if (modo === "trimestral") d.setMonth(d.getMonth() + 3);
    else if (modo === "semestral") d.setMonth(d.getMonth() + 6);
    else if (modo === "anual") d.setFullYear(d.getFullYear() + 1);
    return d.toISOString().slice(0, 10);
  };
  // La fecha hasta SIEMPRE es la que elige el usuario — nunca se calcula automático
  const fechaHastaEfectiva = fechaHasta;

  // ── Cálculo de suplemento de una tropa en un rango de fechas ─────────────
  // Retorna { kgSup, pesosSup, detallesMes } para el período [desde, hasta]
  // Cada mes tiene su propio kgDia. Itera día a día y suma el kgDia del mes correspondiente.
  const calcSuplemento = (tropa, desde, hasta) => {
    const sup = tropa.suplemento;
    if (!sup || !sup.activo || !sup.precioPorKg || sup.precioPorKg <= 0) return { kgSup: 0, pesosSup: 0, detallesMes: [] };
    const cab = tropa.cabActual ?? tropa.cab;
    if (cab <= 0) return { kgSup: 0, pesosSup: 0, detallesMes: [] };

    const dInicio = new Date(desde);
    const dFin    = new Date(hasta || new Date());

    // kgDiaPorMes: objeto { 1: 2.5, 2: 0, 3: 1.8, ... } — si el mes no está o es 0 no suma
    const kgDiaPorMes = sup.kgDiaPorMes ?? {};

    // Acumular por mes para el detalle
    const acumMes = {}; // { "2026-04": { dias, kgTotal } }

    let d = new Date(dInicio);
    while (d < dFin) {
      const m  = d.getUTCMonth() + 1;        // 1-12 (UTC: la fecha se parseó en UTC; en Argentina getMonth() corría el día 1 al mes anterior)
      const kg = kgDiaPorMes[m] ?? 0;
      if (kg > 0) {
        const key = `${d.getUTCFullYear()}-${String(m).padStart(2,"0")}`;
        if (!acumMes[key]) acumMes[key] = { mes: m, anio: d.getUTCFullYear(), label: MESES_LABELS[m-1], kgDia: kg, dias: 0, kgTotal: 0 };
        acumMes[key].dias++;
        acumMes[key].kgTotal += kg;
      }
      d.setUTCDate(d.getUTCDate() + 1);
    }

    const detallesMes = Object.values(acumMes);
    const kgSup    = Math.round(detallesMes.reduce((s, x) => s + cab * x.kgTotal, 0) * 10) / 10;
    const pesosSup = Math.round(kgSup * sup.precioPorKg);
    const diasConSup = detallesMes.reduce((s, x) => s + x.dias, 0);
    return { kgSup, pesosSup, diasConSup, detallesMes };
  };

  const fmtN    = (n) => Math.round(n).toLocaleString("es-AR");
  const fmtPesos = (n) => "$" + Math.round(n).toLocaleString("es-AR");
  // "1.500.000" / "1.500.000,50" / "1500000" / "$ 1,500,000" → número (el punto de miles argentino no es decimal)
  const parseMontoAR = (str) => {
    let t = String(str ?? "").trim().replace(/[$\s]/g, "");
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
    else if (/^\d+(,\d+)?$/.test(t)) t = t.replace(",", ".");
    else t = t.replace(/,/g, "");
    return parseFloat(t) || 0;
  };
  const fmtK1   = fmtPesos; // alias para no romper usos existentes
  const fmtFecha = (f) => {
    if (!f) return "—";
    const [y, m, d] = f.split("-");
    return `${d}/${m}/${y.slice(2)}`;
  };
  const toast = onToast || ((msg) => console.log(msg));

  // ── Modal Wrapper ─────────────────────────────────────────────────────────
  const ModalWrapper = ({ titulo, children, onClose, onGuardar }) => (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center"
      style={{ background: "rgba(15,23,42,0.6)" }}
      onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="bg-white rounded-t-3xl sm:rounded-3xl w-full sm:max-w-lg p-5 space-y-5 shadow-2xl max-h-[90vh] overflow-y-auto sim-zoom-enter">
        <div className="flex items-center justify-between">
          <h3 className="font-black text-slate-800 text-base">{titulo}</h3>
          <button onClick={onClose} className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 flex items-center justify-center text-slate-500 font-black transition-colors">✕</button>
        </div>
        {children}
        <div className="flex gap-3 pt-2">
          <button onClick={onClose} className="flex-1 py-3 rounded-2xl border-2 border-slate-200 text-slate-600 font-black text-sm hover:bg-slate-50 transition-all">Cancelar</button>
          <button onClick={onGuardar} className="flex-1 py-3 rounded-2xl bg-emerald-500 hover:bg-emerald-600 text-white font-black text-sm shadow-md transition-all active:scale-95">Guardar</button>
        </div>
      </div>
    </div>
  );

  // ── Modal Nueva Tropa ─────────────────────────────────────────────────────
  const ModalNuevaTropa = ({ onClose }) => {
    const GDP_DEFAULTS  = { terneros: 0.6, terneras: 0.6, recria: 0.5, vacas: 0.3, vaquillonas: 0.4, toros: 0.4 };
    const PESO_DEFAULTS = { terneros: 180, terneras: 180, recria: 200, vacas: 380, toros: 450 };
    const [form, setForm] = useState({ cat: "vacas", cab: 10, origen: "", terceroId: terceros[0]?.id ?? "", fechaIngreso: hoyLocalISO(), servicio: "ninguno", pesoEntradaKg: 380, gdpEstimado: 0.3, tropaOrigenId: "", tropaOrigenNombre: "" });
    const set = (k) => (e) => {
      const val = e.target ? e.target.value : e;
      setForm(p => {
        const next = { ...p, [k]: val };
        if (k === "cat") {
          next.pesoEntradaKg = PESO_DEFAULTS[val] ?? 200;
          next.gdpEstimado   = GDP_DEFAULTS[val]  ?? 0.5;
        }
        if (k === "tropaOrigenId") {
          const madre = tropas.find(t => String(t.id) === String(val));
          next.tropaOrigenNombre = madre ? madre.origen : "";
          // Auto-fill origen with mother tropa name
          if (madre) next.origen = madre.origen;
        }
        return next;
      });
    };
    const guardar = () => {
      if (!form.origen.trim() || form.cab <= 0) { toast("Completá origen y cabezas", "warn"); return; }
      if (!form.terceroId) { toast("Seleccioná un propietario", "warn"); return; }
      setTropas(prev => [...prev, { ...form, cab: Number(form.cab), cabActual: Number(form.cab), terceroId: Number(form.terceroId), pesoEntradaKg: parseFloat(form.pesoEntradaKg) || 0, gdpEstimado: parseFloat(form.gdpEstimado) || 0, id: Date.now() }]);
      toast(`✅ Tropa ${form.origen} (${form.cab} cab) agregada`, "success");
      onClose();
    };
    return (
      <ModalWrapper titulo="Nueva tropa de pastaje" onClose={onClose} onGuardar={guardar}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="sm:col-span-2">
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Origen / descripción</label>
            <input value={form.origen} onChange={set("origen")} placeholder="Ej: Londero, Marca líquida, Compra…"
              className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
          <div className="sm:col-span-2">
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Propietario (tercero)</label>
            <select value={form.terceroId} onChange={set("terceroId")}
              className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400">
              <option value="">— Seleccioná propietario —</option>
              {terceros.map(t => <option key={t.id} value={t.id}>{t.nombre}</option>)}
            </select>
            {terceros.length === 0 && <p className="text-xs text-amber-600 mt-1">⚠ Primero agregá un propietario en la pestaña Tropas</p>}
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Categoría</label>
            <select value={form.cat} onChange={set("cat")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400">
              {CATS.map(c => <option key={c.id} value={c.id}>{c.emoji} {c.label}</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Cabezas</label>
            <input type="number" min="1" value={form.cab} onChange={set("cab")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Fecha ingreso</label>
            <input type="date" value={form.fechaIngreso} onChange={set("fechaIngreso")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Servicio</label>
            <select value={form.servicio} onChange={set("servicio")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400">
              <option value="ninguno">Sin servicio</option>
              <option value="verano">Servicio verano</option>
              <option value="otoño">Servicio otoño</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Peso entrada (kg/cab)</label>
            <input type="number" min="50" value={form.pesoEntradaKg} onChange={set("pesoEntradaKg")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
            <p className="text-xs text-slate-400 mt-1">Terneros: 180 kg · Recría: 200 kg</p>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">GDP estimado (kg/día)</label>
            <input type="number" min="0.1" step="0.05" value={form.gdpEstimado} onChange={set("gdpEstimado")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
            <p className="text-xs text-slate-400 mt-1">Terneros: 0.6 · Recría: 0.5 · Vacas: 0.3</p>
          </div>
          {tropas.length > 0 && (
            <div className="sm:col-span-2">
              <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Cría de tropa existente (opcional)</label>
              <select value={form.tropaOrigenId} onChange={set("tropaOrigenId")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400">
                <option value="">— Sin vínculo (tropa independiente) —</option>
                {tropas.map(t => <option key={t.id} value={t.id}>{t.origen} ({t.cabActual ?? t.cab} cab)</option>)}
              </select>
              <p className="text-xs text-slate-400 mt-1">Si estos animales son crías de otra tropa, vinculálos para trazabilidad. Si la tropa madre se vende, esta tropa queda registrada igual.</p>
            </div>
          )}
        </div>
      </ModalWrapper>
    );
  };

  // ── Modal Egreso — solo movimiento de stock, sin cobro ───────────────────
  // El cobro se liquida siempre por período (trimestre/semestre/año/fecha).
  // El egreso registra el cambio de cabezas y el tramo que "cerró" para esa
  // cantidad, de modo que la liquidación futura lo tome correctamente.
  const ModalEgreso = ({ tropa, onClose }) => {
    const cabActual = tropa.cabActual ?? tropa.cab;
    const [form, setForm] = useState({
      cantidad: cabActual,
      fechaEgreso: hoyLocalISO(),
      motivo: "venta",
      obs: "",
    });
    const set = (k) => (e) => setForm(p => ({ ...p, [k]: e.target ? e.target.value : e }));
    const cab = Math.min(Number(form.cantidad) || 0, cabActual);
    // Días desde el último corte de cobro (o desde ingreso si nunca se cobró)
    const ultimoCobro = (tropa.ultimoCobro) || tropa.fechaIngreso;
    const diasDesdeCorte = diasEntre(ultimoCobro, form.fechaEgreso);
    const diasTotales    = diasEntre(tropa.fechaIngreso, form.fechaEgreso);
    const kgMes = precios[tropa.cat] ?? 6;
    // kg del tramo que se cierra (desde último corte hasta egreso)
    const kgTramo = cab * kgMes * (diasDesdeCorte / 30);

    const guardar = () => {
      if (cab <= 0) { toast("Ingresá la cantidad que sale", "warn"); return; }
      // Registrar el movimiento de stock en la tropa:
      // - bajamos cabezas
      // - guardamos el tramo cerrado para que la próxima liquidación no lo duplique
      const tramoEgreso = {
        fecha: form.fechaEgreso,
        cab,
        desdeCorte: ultimoCobro,
        dias: diasDesdeCorte,
        kgTramo: Math.round(kgTramo * 10) / 10,
        motivo: form.motivo,
        obs: form.obs,
      };
      setTropas(prev => prev.map(t =>
        t.id === tropa.id
          ? {
              ...t,
              cabActual: (t.cabActual ?? t.cab) - cab,
              tramosEgreso: [...(t.tramosEgreso || []), tramoEgreso],
            }
          : t
      ));
      // También lo registramos en periodos como evento visible en la pestaña Eventos
      setPeriodos(prev => [...prev, {
        id: Date.now(), tipo: "evento", subtipo: "egreso",
        tropaOrigen: tropa.origen, cat: tropa.cat,
        cab, fecha: form.fechaEgreso, motivo: form.motivo, obs: form.obs,
        diasEstadia: diasTotales,
        kgTramoInfo: Math.round(kgTramo * 10) / 10,
        estado: "registrado",
      }]);
      toast(`✅ Egreso registrado: ${cab} cab de ${tropa.origen} al ${fmtFecha(form.fechaEgreso)}`, "success");
      onClose();
    };

    return (
      <ModalWrapper titulo={`Egreso de stock — ${tropa.origen}`} onClose={onClose} onGuardar={guardar}>
        <div className="rounded-2xl bg-blue-50 border-2 border-blue-200 px-4 py-3 text-xs text-blue-700 font-semibold mb-1">
          ℹ️ Esto solo actualiza el stock. El cobro se hace desde la pestaña <b>Cobros</b> al cerrar el período.
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Cabezas que salen</label>
            <input type="number" min="1" max={cabActual} value={form.cantidad} onChange={set("cantidad")}
              className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
            <p className="text-xs text-slate-400 mt-1">Máx: {cabActual} cab</p>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Fecha de salida</label>
            <input type="date" value={form.fechaEgreso} onChange={set("fechaEgreso")}
              className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Motivo</label>
            <select value={form.motivo} onChange={set("motivo")}
              className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400">
              <option value="venta">Venta / terminación</option>
              <option value="descarte">Descarte</option>
              <option value="mortandad">Mortandad</option>
              <option value="retiro">Retiro dueño</option>
              <option value="otro">Otro</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Observaciones</label>
            <input value={form.obs} onChange={set("obs")} placeholder="Opcional"
              className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
        </div>
        {/* Info del tramo que queda descolgado hasta el próximo cobro */}
        <div className="rounded-2xl bg-slate-50 border-2 border-slate-200 p-4 space-y-2">
          <p className="text-xs font-black uppercase tracking-widest text-slate-500">Tramo acumulado por estas cabezas</p>
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="bg-white rounded-xl p-2 border border-slate-200">
              <p className="text-xs text-slate-400">Días en campo</p>
              <p className="font-black text-slate-800 text-sm">{diasTotales} días</p>
            </div>
            <div className="bg-white rounded-xl p-2 border border-slate-200">
              <p className="text-xs text-slate-400">Desde último cobro</p>
              <p className="font-black text-slate-700 text-sm">{diasDesdeCorte} días</p>
            </div>
            <div className="bg-white rounded-xl p-2 border border-slate-200">
              <p className="text-xs text-slate-400">kg aprox. del tramo</p>
              <p className="font-black text-amber-700 text-sm">{fmtN(Math.round(kgTramo))} kg</p>
            </div>
          </div>
          <p className="text-xs text-slate-400 italic">
            Se liquidará junto con el próximo cobro del período. {cab} cab × {kgMes} kg/mes × {diasDesdeCorte} días ÷ 30
          </p>
        </div>
      </ModalWrapper>
    );
  };

  // ── Modal Evento ──────────────────────────────────────────────────────────
  const ModalEvento = ({ onClose }) => {
    const [form, setForm] = useState({ tipo: "servicio-verano", tropaId: tropas[0]?.id ?? "", fecha: hoyLocalISO(), cab: 0, obs: "" });
    const set = (k) => (e) => setForm(p => ({ ...p, [k]: e.target ? e.target.value : e }));
    const tropaSelec = tropas.find(t => String(t.id) === String(form.tropaId));
    const guardar = () => {
      const evento = { id: Date.now(), ...form, cab: Number(form.cab), tropaOrigen: tropaSelec?.origen || "—", cat: tropaSelec?.cat || "vacas", tipo: form.tipo, estado: "registrado" };
      setPeriodos(prev => [...prev, { ...evento, tipo: "evento" }]);
      if (form.tipo === "mortandad" && tropaSelec && Number(form.cab) > 0) {
        // Igual que un egreso: se guardan los días que estuvieron, así el cobro los incluye y los lista.
        const disp  = tropaSelec.cabActual ?? tropaSelec.cab;
        const cabM  = Math.min(Number(form.cab), disp);
        const ult   = tropaSelec.ultimoCobro || tropaSelec.fechaIngreso;
        const diasM = Math.max(0, diasEntre(ult, form.fecha));
        const kgM   = Math.round(cabM * (precios[tropaSelec.cat] ?? 6) * (diasM / 30) * 10) / 10;
        setTropas(prev => prev.map(t => t.id === tropaSelec.id ? {
          ...t,
          cabActual: Math.max(0, (t.cabActual ?? t.cab) - cabM),
          tramosEgreso: [...(t.tramosEgreso || []), { fecha: form.fecha, cab: cabM, desdeCorte: ult, dias: diasM, kgTramo: kgM, motivo: "mortandad", obs: form.obs || "" }],
        } : t));
      }
      toast(`✅ Evento registrado: ${form.tipo} — ${tropaSelec?.origen}`, "success");
      onClose();
    };
    return (
      <ModalWrapper titulo="Registrar evento" onClose={onClose} onGuardar={guardar}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Tipo de evento</label>
            <select value={form.tipo} onChange={set("tipo")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400">
              <option value="servicio-verano">Servicio verano</option>
              <option value="servicio-otoño">Servicio otoño</option>
              <option value="destete">Destete</option>
              <option value="mortandad">Mortandad</option>
              <option value="otro">Otro</option>
            </select>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Tropa</label>
            <select value={form.tropaId} onChange={set("tropaId")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400">
              {tropas.filter(t => (t.cabActual ?? t.cab) > 0).map(t => <option key={t.id} value={t.id}>{t.origen} ({t.cabActual ?? t.cab} cab)</option>)}
            </select>
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Fecha</label>
            <input type="date" value={form.fecha} onChange={set("fecha")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">{form.tipo === "mortandad" ? "Bajas" : "Cabezas involucradas"}</label>
            <input type="number" min="0" value={form.cab} onChange={set("cab")} className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
          <div className="sm:col-span-2">
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Observaciones</label>
            <input value={form.obs} onChange={set("obs")} placeholder="Opcional" className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400" />
          </div>
        </div>
      </ModalWrapper>
    );
  };

  // Salidas múltiples (venta/traslado): descuenta cada tropa y guarda el tramo
  // con su fecha, para que el próximo cobro prorratee los días correctamente.
  const ModalEgresosMulti = ({ onClose }) => {
    const hoy2 = hoyLocalISO();
    const tropasConCab = tropas.filter(t => (t.cabActual ?? t.cab) > 0);
    const lineaNueva = () => ({ tropaId: tropasConCab[0]?.id ?? "", cantidad: 1, fecha: hoy2, tipo: "venta", obs: "" });
    const [lineas, setLineas] = useState([lineaNueva()]);
    const setLin = (i, patch) => setLineas(ls => ls.map((l, k) => k === i ? { ...l, ...patch } : l));
    const addLin = () => setLineas(ls => [...ls, lineaNueva()]);
    const delLin = (i) => setLineas(ls => ls.filter((_, k) => k !== i));
    const kgTramoDe = (l) => {
      const t = tropas.find(x => String(x.id) === String(l.tropaId));
      if (!t) return 0;
      const dias = diasEntre(t.ultimoCobro || t.fechaIngreso, l.fecha);
      return (Number(l.cantidad) || 0) * (precios[t.cat] ?? 6) * (dias / 30);
    };
    const guardar = () => {
      const porTropa = {};
      lineas.forEach(l => {
        const cab = Number(l.cantidad) || 0;
        if (cab <= 0) return;
        const t = tropas.find(x => String(x.id) === String(l.tropaId));
        if (!t) return;
        const ult = t.ultimoCobro || t.fechaIngreso;
        const dias = diasEntre(ult, l.fecha);
        const kgTramo = Math.round(cab * (precios[t.cat] ?? 6) * (dias / 30) * 10) / 10;
        if (!porTropa[t.id]) porTropa[t.id] = { total: 0, tramos: [], eventos: [] };
        porTropa[t.id].total += cab;
        porTropa[t.id].tramos.push({ fecha: l.fecha, cab, desdeCorte: ult, dias, kgTramo, motivo: l.tipo, obs: l.obs });
        porTropa[t.id].eventos.push({ id: Date.now() + Math.floor(Math.random() * 1e6), tipo: "evento", subtipo: "egreso", tropaOrigen: t.origen, cat: t.cat, cab, fecha: l.fecha, motivo: l.tipo, obs: l.obs, kgTramoInfo: kgTramo, estado: "registrado" });
      });
      const ids = Object.keys(porTropa);
      if (!ids.length) { toast("Cargá al menos una salida con cantidad.", "warn"); return; }
      for (const id of ids) {
        const t = tropas.find(x => String(x.id) === String(id));
        const disp = t.cabActual ?? t.cab;
        if (porTropa[id].total > disp) { toast("No podés sacar " + porTropa[id].total + " de " + t.origen + " (hay " + disp + ").", "warn"); return; }
      }
      setTropas(prev => prev.map(t => {
        const p = porTropa[t.id];
        if (!p) return t;
        return { ...t, cabActual: Math.max(0, (t.cabActual ?? t.cab) - p.total), tramosEgreso: [...(t.tramosEgreso || []), ...p.tramos] };
      }));
      setPeriodos(prev => [...prev, ...ids.flatMap(id => porTropa[id].eventos)]);
      const totCab = ids.reduce((s, id) => s + porTropa[id].total, 0);
      toast("✅ " + ids.reduce((s, id) => s + porTropa[id].eventos.length, 0) + " salida(s) · " + totCab + " cab registradas", "success");
      onClose();
    };
    return (
      <ModalWrapper titulo="Sacar animales (venta / traslado)" onClose={onClose} onGuardar={guardar}>
        <div className="space-y-2">
          {tropasConCab.length === 0 && <p className="text-sm text-slate-400 text-center py-4">No hay tropas con animales para sacar.</p>}
          {lineas.map((l, i) => (
            <div key={i} className="rounded-xl p-2.5" style={{ background: "#F7FAF7", border: "1px solid #E6EBE5" }}>
              <div className="flex items-center gap-2 mb-2">
                <select value={l.tropaId} onChange={e => setLin(i, { tropaId: e.target.value })} className="flex-1 border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm font-bold focus:outline-none">
                  {tropasConCab.map(t => <option key={t.id} value={t.id}>{t.origen} ({t.cabActual ?? t.cab} cab)</option>)}
                </select>
                {lineas.length > 1 && <button onClick={() => delLin(i)} className="text-slate-300 hover:text-red-500 font-black px-1 shrink-0">✕</button>}
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="text-[10px] font-bold text-slate-400">Cantidad</label>
                  <input type="number" min="0" value={l.cantidad} onChange={e => setLin(i, { cantidad: e.target.value })} className="mt-0.5 w-full border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm focus:outline-none" />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-400">Fecha</label>
                  <input type="date" value={l.fecha} onChange={e => setLin(i, { fecha: e.target.value })} className="mt-0.5 w-full border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm focus:outline-none" />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-400">Tipo</label>
                  <select value={l.tipo} onChange={e => setLin(i, { tipo: e.target.value })} className="mt-0.5 w-full border-2 border-slate-200 rounded-lg px-2 py-1.5 text-sm font-bold focus:outline-none">
                    <option value="venta">💚 Venta</option>
                    <option value="traslado">🚚 Traslado</option>
                  </select>
                </div>
              </div>
              <p className="text-right text-[11px] mt-1" style={{ color: "#8A9A9E" }}>Cobra ~{fmtN(Math.round(kgTramoDe(l)))} kg nov por estos días</p>
            </div>
          ))}
          {tropasConCab.length > 0 && (
            <button onClick={addLin} className="w-full py-2 rounded-xl border-2 border-dashed text-sm font-black" style={{ borderColor: "#9DBAB0", color: "#163D44", background: "#fff" }}>+ Agregar salida</button>
          )}
          <p className="text-[11px] leading-relaxed" style={{ color: "#8A9A9E" }}>Cada salida descuenta las cabezas de su tropa y guarda los días que estuvieron, para que el próximo cobro los prorratee bien aunque salgan a mitad de período.</p>
        </div>
      </ModalWrapper>
    );
  };

  // Pago de un cobro (con monto real recibido) o pago a cuenta suelto.
  // La diferencia se guarda en kg de novillo al índice del día del pago.
  const ModalPagoCuenta = ({ ctx, onClose }) => {
    const cobro  = ctx?.modo === "cobro" ? periodos.find(p => p.id === ctx.cobroId) : null;
    const aPagar = cobro ? Math.round(cobro.aPagar ?? cobro.totalPesos ?? cobro.pesos ?? 0) : 0;
    const propId = (cobro ? (cobro.propietarioId ?? ctx.propietarioId) : ctx?.propietarioId) ?? terceros[0]?.id;
    const prop   = terceros.find(t => String(t.id) === String(propId));
    const [monto,  setMonto]  = useState(cobro ? String(aPagar) : "");
    const [fecha,  setFecha]  = useState(hoy);
    const [indice, setIndice] = useState(String(Math.round(precioNov || 0)));
    const [nota,   setNota]   = useState("");
    const m    = Math.round(parseFloat(monto) || 0);
    const idx  = parseFloat(indice) || 0;
    const diff = cobro ? m - aPagar : m;                 // + a favor del cliente · − el cliente debe
    const kgDiff = idx > 0 ? Math.round((diff / idx) * 10000) / 10000 : 0;   // 4 decimales: al mismo índice vuelve el monto exacto
    const guardar = () => {
      if (idx <= 0) { toast("Poné el índice novillo del día del pago", "warn"); return; }
      if (!cobro && m <= 0) { toast("Poné el monto que te pagaron", "warn"); return; }
      const mov = Math.abs(diff) >= 1 ? {
        id: Date.now(), tipo: "cuenta", subtipo: diff > 0 ? "credito" : "deuda",
        propietarioId: propId, fecha, pesos: diff, indice: idx, kg: kgDiff,
        cobroId: cobro ? cobro.id : null,
        nota: cobro
          ? (diff > 0 ? "Pagó de más en el cobro al " : "Pagó de menos en el cobro al ") + fmtFecha(cobro.fechaHasta)
          : (nota.trim() || "Pago a cuenta"),
      } : null;
      // Una sola escritura: marcar el cobro y agregar el movimiento juntos
      setPeriodos(prev => [
        ...prev.map(p => (cobro && p.id === cobro.id) ? { ...p, estado: "pagado", fechaPago: fecha, montoPagado: m } : p),
        ...(mov ? [mov] : []),
      ]);
      toast(cobro
        ? (mov ? (diff > 0 ? "✅ Cobrado · quedan " + fmtKg1(kgDiff) + " kg nov a cuenta" : "✅ Cobrado · quedan " + fmtKg1(-kgDiff) + " kg nov adeudados") : "✅ Cobro marcado como pagado")
        : "✅ Pago a cuenta: " + fmtPesos(m) + " = " + fmtKg1(kgDiff) + " kg nov", "success");
      onClose();
    };
    const inp = "mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 focus:outline-none";
    return (
      <ModalWrapper titulo={cobro ? "Registrar cobro" : "Pago a cuenta"} onClose={onClose} onGuardar={guardar}>
        <div className="space-y-3">
          {prop && <p className="text-sm text-slate-500">Propietario: <b className="text-slate-800">{prop.nombre}</b></p>}
          {cobro && (
            <div style={{ borderRadius: 12, background: "#F4F7F3", border: "1px solid #E6EBE5", padding: 12 }}>
              <p className="text-xs text-slate-500">A pagar en este cobro (corte {fmtFecha(cobro.fechaHasta)})</p>
              <p className="text-xl font-black text-slate-800">{fmtPesos(aPagar)}</p>
            </div>
          )}
          <div>
            <label className="text-xs font-bold text-slate-500">{cobro ? "¿Cuánto te pagó?" : "Monto que te dejó a cuenta"}</label>
            <input type="number" min="0" inputMode="numeric" value={monto} onChange={e => setMonto(e.target.value)} className={inp + " text-lg font-black"} />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-xs font-bold text-slate-500">Fecha del pago</label>
              <input type="date" value={fecha} onChange={e => setFecha(e.target.value)} className={inp + " text-sm"} />
            </div>
            <div>
              <label className="text-xs font-bold text-slate-500">Índice novillo ese día ($/kg)</label>
              <input type="number" min="0" inputMode="decimal" value={indice} onChange={e => setIndice(e.target.value)} className={inp + " text-sm font-bold"} />
            </div>
          </div>
          {!cobro && (
            <div>
              <label className="text-xs font-bold text-slate-500">Nota (opcional)</label>
              <input type="text" value={nota} onChange={e => setNota(e.target.value)} placeholder="Ej: excedente del pago de noviembre" className={inp + " text-sm"} />
            </div>
          )}
          {Math.abs(diff) >= 1 && idx > 0 && (
            <div style={{ borderRadius: 12, padding: 12, background: diff > 0 ? "#E9F4EC" : "#FBEAEA", border: "1px solid " + (diff > 0 ? "#9FD4AC" : "#E7A9A9") }}>
              {diff > 0 ? (
                <p className="text-sm font-bold" style={{ color: "#1F7A3D" }}>Quedan {fmtPesos(diff)} a cuenta = {fmtKg1(kgDiff)} kg de novillo (a ${fmtN(idx)}/kg). Se le descuentan en el próximo cobro, al índice de ese día.</p>
              ) : (
                <p className="text-sm font-bold" style={{ color: "#C23B3B" }}>Faltan {fmtPesos(-diff)} = {fmtKg1(-kgDiff)} kg de novillo adeudados (a ${fmtN(idx)}/kg). Se suman al próximo cobro.</p>
              )}
            </div>
          )}
          {cobro && Math.abs(diff) < 1 && <p className="text-sm text-slate-500">Pago justo: no queda saldo a cuenta.</p>}
          <p className="text-[11px] text-slate-400">Usá el índice del día en que te pagaron. Por defecto aparece el que tenés cargado hoy en la configuración de cobro.</p>
        </div>
      </ModalWrapper>
    );
  };

  // ── Modal Suplemento ─────────────────────────────────────────────────────
  const MESES_LABELS = ["Ene","Feb","Mar","Abr","May","Jun","Jul","Ago","Sep","Oct","Nov","Dic"];
  const ModalSuplemento = ({ tropa, onClose }) => {
    const supInicial = tropa.suplemento ?? {
      activo: false, precioPorKg: 0,
      kgDiaPorMes: {},
      usarFechas: false, fechaDesde: "", fechaHasta: "",
    };
    const [sup, setSup] = useState(supInicial);
    const setS = (k) => (v) => setSup(p => ({ ...p, [k]: v }));

    // kg/día de un mes en particular
    const setKgMes = (m, val) => setSup(p => ({
      ...p,
      kgDiaPorMes: { ...p.kgDiaPorMes, [m]: parseFloat(val) || 0 },
    }));

    const cab = tropa.cabActual ?? tropa.cab;

    // Atajos: poner el mismo valor a un rango de meses
    const setRango = (meses, val) => setSup(p => {
      const nuevo = { ...p.kgDiaPorMes };
      meses.forEach(m => { nuevo[m] = val; });
      return { ...p, kgDiaPorMes: nuevo };
    });

    // Preview total por mes
    const previewMeses = MESES_LABELS.map((lbl, i) => {
      const m   = i + 1;
      const kg  = sup.kgDiaPorMes?.[m] ?? 0;
      const diasMes = new Date(2026, m, 0).getDate(); // días en ese mes
      return { m, lbl, kg, kgTotal: kg * diasMes * cab, pesos: kg * diasMes * cab * (sup.precioPorKg || 0) };
    });
    const kgAnual   = previewMeses.reduce((s, x) => s + x.kgTotal, 0);
    const pesosAnual = previewMeses.reduce((s, x) => s + x.pesos, 0);

    const guardar = () => {
      const tieneConsumo = Object.values(sup.kgDiaPorMes ?? {}).some(v => v > 0);
      setTropas(prev => prev.map(t =>
        t.id === tropa.id
          ? { ...t, suplemento: { ...sup, activo: tieneConsumo && sup.precioPorKg > 0 } }
          : t
      ));
      toast(`✅ Suplemento de ${tropa.origen} actualizado`, "success");
      onClose();
    };

    return (
      <ModalWrapper titulo={`💊 Suplemento — ${tropa.origen}`} onClose={onClose} onGuardar={guardar}>
        <div className="space-y-5">

          {/* Precio del suplemento */}
          <div>
            <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Precio del suplemento ($/kg)</label>
            <input type="number" step="10" min="0" value={sup.precioPorKg}
              onChange={e => setS("precioPorKg")(parseFloat(e.target.value) || 0)}
              className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm font-mono font-black text-center focus:outline-none focus:border-amber-400" />
          </div>

          {/* Grilla de consumo por mes */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-bold text-slate-500 uppercase tracking-wider">Consumo por mes (kg/animal/día)</p>
            </div>
            <p className="text-xs text-slate-400 mb-3">Dejá en 0 los meses que no consume</p>

            <div className="space-y-1.5">
              {MESES_LABELS.map((lbl, i) => {
                const m      = i + 1;
                const kg     = sup.kgDiaPorMes?.[m] ?? 0;
                const activo = kg > 0;
                const kgMesTotal = kg * new Date(2026, m, 0).getDate() * cab;
                return (
                  <div key={m} className={`flex items-center gap-3 rounded-xl px-3 py-2 border transition-all ${activo ? "bg-amber-50 border-amber-200" : "bg-slate-50 border-slate-200"}`}>
                    <span className={`text-xs font-black w-8 ${activo ? "text-amber-700" : "text-slate-400"}`}>{lbl}</span>
                    <input
                      type="number" step="any" min="0" inputMode="decimal" value={kg === 0 ? "" : kg}
                      placeholder="0,000"
                      onChange={e => setKgMes(m, e.target.value)}
                      className={`w-20 border rounded-lg px-2 py-1 text-sm font-mono font-black text-center focus:outline-none transition-all ${activo ? "border-amber-300 bg-white text-amber-800 focus:border-amber-500" : "border-slate-200 bg-white text-slate-500 focus:border-slate-400"}`}
                    />
                    <span className="text-xs text-slate-400">kg/ani/día</span>
                    {activo && sup.precioPorKg > 0 && (
                      <div className="ml-auto text-right">
                        <span className="text-xs text-amber-600 font-bold">{fmtN(Math.round(kgMesTotal))} kg</span>
                        <span className="text-xs text-slate-400 ml-2">{fmtPesos(kgMesTotal * sup.precioPorKg)}</span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Atajos */}
            <div className="flex gap-2 mt-3 flex-wrap">
              <button onClick={() => setRango([1,2,3,4,5,6,7,8,9,10,11,12], 0)}
                className="text-xs font-bold px-3 py-1.5 rounded-xl bg-slate-100 text-slate-600 border border-slate-200 hover:bg-slate-200 transition-all">
                Limpiar todo
              </button>
              <button onClick={() => setRango([4,5,6,7,8,9], sup.kgDiaPorMes?.[4] || 2)}
                className="text-xs font-bold px-3 py-1.5 rounded-xl bg-amber-50 text-amber-700 border border-amber-200 hover:bg-amber-100 transition-all">
                Otoño-inv (Abr→Sep)
              </button>
              <button onClick={() => setRango([10,11,12,1,2,3], sup.kgDiaPorMes?.[10] || 1)}
                className="text-xs font-bold px-3 py-1.5 rounded-xl bg-sky-50 text-sky-700 border border-sky-200 hover:bg-sky-100 transition-all">
                Primavera-ver
              </button>
            </div>
          </div>

          {/* Resumen anual */}
          {kgAnual > 0 && (
            <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-3.5">
              <p className="text-xs font-black uppercase tracking-widest text-amber-700 mb-2">Proyección anual · {cab} cab</p>
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-white rounded-xl border border-amber-100 p-2.5 text-center">
                  <p className="text-xs text-amber-500">kg totales/año</p>
                  <p className="font-black text-amber-800 text-lg">{fmtN(Math.round(kgAnual))} kg</p>
                </div>
                <div className="bg-white rounded-xl border border-amber-100 p-2.5 text-center">
                  <p className="text-xs text-amber-500">$ totales/año</p>
                  <p className="font-black text-amber-800 text-lg">{fmtPesos(pesosAnual)}</p>
                </div>
              </div>
              {/* Barra visual por mes */}
              <div className="mt-3 flex items-end gap-1 h-12">
                {previewMeses.map(x => {
                  const maxKg = Math.max(...previewMeses.map(p => p.kgTotal), 1);
                  const h = Math.round((x.kgTotal / maxKg) * 100);
                  return (
                    <div key={x.m} className="flex-1 flex flex-col items-center gap-0.5" title={`${x.lbl}: ${fmtN(Math.round(x.kgTotal))} kg`}>
                      <div className="w-full rounded-t-sm transition-all" style={{ height: `${h}%`, background: h > 0 ? "#d97706" : "#e2e8f0", minHeight: h > 0 ? 3 : 0 }} />
                      <span className="text-[9px] text-slate-400">{x.lbl.slice(0,1)}</span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </ModalWrapper>
    );
  };

  // ── Modal Tercero ─────────────────────────────────────────────────────────
  const ModalTercero = ({ onClose }) => {
    const [nombre, setNombre] = useState("");
    const guardar = () => {
      if (!nombre.trim()) return;
      setTerceros(prev => [...prev, { id: Date.now(), nombre: nombre.trim() }]);
      toast(`✅ Tercero "${nombre}" agregado`, "success");
      onClose();
    };
    return (
      <ModalWrapper titulo="Agregar tercero" onClose={onClose} onGuardar={guardar}>
        <div>
          <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">Nombre del tercero</label>
          <input value={nombre} onChange={e => setNombre(e.target.value)} placeholder="Ej: García, Estancia Don Juan…"
            className="mt-1 w-full border-2 border-slate-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:border-emerald-400"
            autoFocus onKeyDown={e => e.key === "Enter" && guardar()} />
        </div>
      </ModalWrapper>
    );
  };

  // ── Tabs ──────────────────────────────────────────────────────────────────
  const TABS = [
    { id: "tropas",  label: "Tropas",  emoji: "🐄" },
    { id: "eventos", label: "Eventos", emoji: "📋" },
    { id: "cobros",  label: "Cobros",  emoji: "💰" },
    { id: "resumen", label: "Resumen", emoji: "📊" },
  ];
  // ── Vista Tropas ──────────────────────────────────────────────────────────
  // ── Vista Tropas ──────────────────────────────────────────────────────────
  const VistaTropas = () => {
    const svcLabel = { verano: "Serv. verano", "otoño": "Serv. otoño" };
    const svcColor = { verano: "bg-sky-100 text-sky-700 border-sky-200", "otoño": "bg-amber-100 text-amber-700 border-amber-200" };

    // ── DETALLE propietario ────────────────────────────────────────────────
    if (propSelec !== null) {
      const prop = terceros.find(t => t.id === propSelec);
      if (!prop) { setPropSelec(null); return null; }
      // Tropas sin terceroId se consideran del primer propietario (migración automática)
      const tropasDelProp = tropas.filter(t => {
        const tid = dueñoDe(t);
        return tid === prop.id && (t.cabActual ?? t.cab) > 0;
      });
      const cabTotal = tropasDelProp.reduce((s, t) => s + (t.cabActual ?? t.cab), 0);
      const kgTotal  = tropasDelProp.reduce((s, t) => s + kgDevengados(t, null), 0);
      return (
        <div className="space-y-4">
          <button onClick={() => setPropSelec(null)}
            className="flex items-center gap-2 text-slate-500 hover:text-slate-800 text-xs font-bold uppercase tracking-widest transition-colors">
            ← Volver a propietarios
          </button>
          <div className="bg-emerald-700 rounded-3xl p-4 text-white shadow-lg">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-white/20 font-black text-lg flex items-center justify-center">
                {prop.nombre.slice(0,2).toUpperCase()}
              </div>
              <div className="flex-1">
                <p className="font-black text-xl">👤 {prop.nombre}</p>
                <p className="text-emerald-200 text-xs">{cabTotal} cab · {fmtN(Math.round(kgTotal))} kg nov devengados</p>
              </div>
              <div className="text-right">
                <p className="text-xs text-emerald-300">Total devengado</p>
                <p className="font-black text-2xl">{fmtPesos(kgTotal * precioNov)}</p>
              </div>
            </div>
          </div>
          {CATS.filter(c => tropasDelProp.some(t => t.cat === c.id)).map(cat => {
            const col = CAT_COLORS[cat.id];
            const tropasDeEstacat = tropasDelProp.filter(t => t.cat === cat.id);
            return (
              <div key={cat.id} className={`rounded-3xl border-2 overflow-hidden shadow-sm ${col.border} ${col.bg}`}>
                <div className={`h-1.5 ${col.strip}`} />
                <div className="p-4">
                  <div className="flex items-center justify-between mb-3">
                    <div className="flex items-center gap-2">
                      <span className="text-xl">{cat.emoji}</span>
                      <span className={`text-xs font-black uppercase tracking-widest ${col.text}`}>{cat.label}</span>
                    </div>
                    <span className={`text-sm font-black ${col.text}`}>{tropasDeEstacat.reduce((s,t) => s+(t.cabActual??t.cab),0)} cab</span>
                  </div>
                  <div className="space-y-2">
                    {tropasDeEstacat.map(t => {
                      const cabAct = t.cabActual ?? t.cab;
                      const kgHoy  = kgDevengados(t, null);
                      return (
                        <div key={t.id} className="bg-white/80 rounded-2xl border border-white p-3 flex flex-col gap-2">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex-1">
                              <p className="font-black text-slate-800 text-sm">{t.origen}</p>
                              <div className="flex flex-wrap gap-1.5 mt-1">
                                <span className="text-xs bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full border border-slate-200 font-semibold">{cabAct} cab</span>
                                {/* Fecha de ingreso editable */}
                                <label className="text-xs bg-slate-100 text-slate-500 px-2 py-0.5 rounded-full border border-slate-200 cursor-pointer hover:bg-blue-50 hover:border-blue-300 hover:text-blue-700 transition-all flex items-center gap-1" title="Tocá para editar la fecha de ingreso">
                                  ✏️ desde {fmtFecha(t.fechaIngreso)}
                                  <input type="date" value={t.fechaIngreso ?? ""} onChange={e => {
                                    const nueva = e.target.value;
                                    if (!nueva) return;
                                    setTropas(prev => prev.map(x => x.id === t.id ? { ...x, fechaIngreso: nueva } : x));
                                    toast(`✅ Fecha de ${t.origen} actualizada a ${fmtFecha(nueva)}`, "success");
                                  }} className="sr-only" />
                                </label>
                                {(() => {
                                  const corte = t.ultimoCobro || t.fechaIngreso;
                                  const d = Math.round(diasEntre(corte, null));
                                  const dsTodas = tropas.filter(x => (x.cabActual ?? x.cab) > 0).map(x => Math.round(diasEntre(x.ultimoCobro || x.fechaIngreso, null)));
                                  const maxD = dsTodas.length ? Math.max(...dsTodas) : d;
                                  const minD = dsTodas.length ? Math.min(...dsTodas) : d;
                                  const igual = maxD === minD;
                                  const est = igual ? { bg: "#EEF3EE", fg: "#5A6B6E", txt: "" }
                                    : d === maxD ? { bg: "#E9F4EC", fg: "#1F7A3D", txt: " · la que más" }
                                    : d === minD ? { bg: "#FCF6E3", fg: "#8A6D12", txt: " · la que menos" }
                                    : { bg: "#EEF3EE", fg: "#5A6B6E", txt: " · " + (maxD - d) + "d menos que la mayor" };
                                  return (
                                    <span className="text-xs px-2 py-0.5 rounded-full font-bold" style={{ background: est.bg, color: est.fg }}
                                      title={"Devenga desde " + fmtFecha(corte) + (t.ultimoCobro ? " (último cobro)" : " (ingreso)")}>
                                      ⏱ {d} días{est.txt}
                                    </span>
                                  );
                                })()}
                                {svcLabel[t.servicio] && <span className={`text-xs px-2 py-0.5 rounded-full border font-semibold ${svcColor[t.servicio]}`}>{svcLabel[t.servicio]}</span>}
                                {t.cab !== cabAct && <span className="text-xs bg-red-50 text-red-600 px-2 py-0.5 rounded-full border border-red-200 font-semibold">orig {t.cab} → {cabAct}</span>}
                                {t.tropaOrigenNombre && (
                                  <span className="text-xs bg-orange-50 text-orange-700 px-2 py-0.5 rounded-full border border-orange-200 font-semibold">
                                    🔗 cría de {t.tropaOrigenNombre}
                                  </span>
                                )}
                                {t.suplemento?.activo && (
                                  <span className="text-xs bg-amber-50 text-amber-700 px-2 py-0.5 rounded-full border border-amber-200 font-semibold">
                                    💊 {Object.values(t.suplemento.kgDiaPorMes ?? {}).filter(v => v > 0).length} meses · {fmtPesos(t.suplemento.precioPorKg)}/kg
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="text-right">
                              <p className="text-xs text-slate-400">pastaje dev.</p>
                              <p className="font-black text-emerald-700 text-sm">{fmtN(Math.round(kgHoy))} kg</p>
                              <p className="text-xs text-slate-400">{fmtPesos(kgHoy * precioNov)}</p>
                            </div>
                          </div>
                          {/* ── Peso entrada y GDP editables ── */}
                          {(t.cat === "terneras" || t.cat === "terneros" || t.cat === "recria" || t.cat === "vacas" || t.cat === "vaquillonas" || t.cat === "toros") && (
                            <TropaEditorFields
                              tropa={t}
                              cats={CATS}
                              onSave={fields => setTropas(prev => prev.map(x => x.id === t.id ? { ...x, ...fields } : x))}
                            />
                          )}
                          <div className="flex gap-2 pt-1 border-t border-slate-100">
                            <button onClick={() => setTropaSuplemento(t)}
                              className={`flex-1 text-xs font-black py-1.5 rounded-xl border transition-all active:scale-95 ${t.suplemento?.activo ? "bg-amber-50 border-amber-200 text-amber-700 hover:bg-amber-100" : "bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100"}`}>
                              💊 Suplemento
                            </button>
                            <button onClick={() => setTropaEgreso(t)}
                              className="flex-1 text-xs font-black py-1.5 rounded-xl bg-orange-50 border border-orange-200 text-orange-700 hover:bg-orange-100 transition-all active:scale-95">
                              ↑ Egreso
                            </button>
                            <button onClick={() => setConfirmDelete(confirmDelete === t.id ? null : t.id)}
                              className="px-3 text-xs font-black py-1.5 rounded-xl bg-red-50 border border-red-200 text-red-600 hover:bg-red-100 transition-all active:scale-95">✕</button>
                          </div>
                          {confirmDelete === t.id && (
                            <div className="flex gap-2 mt-1">
                              <span className="flex-1 text-xs text-red-600 font-semibold py-1.5 px-2">¿Eliminar {t.origen}?</span>
                              <button onClick={() => { setTropas(prev => prev.filter(x => x.id !== t.id)); setConfirmDelete(null); toast("🗑 Tropa " + t.origen + " eliminada", "warn"); }}
                                className="px-3 text-xs font-black py-1.5 rounded-xl bg-red-500 text-white hover:bg-red-600 transition-all active:scale-95">Sí, eliminar</button>
                              <button onClick={() => setConfirmDelete(null)}
                                className="px-3 text-xs font-black py-1.5 rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200 transition-all active:scale-95">Cancelar</button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
          {tropasDelProp.length === 0 && (
            <div className="text-center py-10 text-slate-400"><p className="text-3xl mb-2">🐄</p><p className="text-sm">Sin tropas asignadas a {prop.nombre}</p></div>
          )}
          <button onClick={() => setModal("tropa")}
            className="w-full py-3 rounded-2xl border-2 border-dashed border-emerald-300 text-emerald-700 font-black text-sm hover:bg-emerald-50 hover:border-emerald-400 transition-all">
            + Agregar tropa a {prop.nombre}
          </button>
        </div>
      );
    }

    // ── LISTA propietarios ─────────────────────────────────────────────────
    return (
      <div className="space-y-4">
        {/* Tarjetas propietarios */}
        {terceros.map(prop => {
          const tropasDelProp = tropas.filter(t => dueñoDe(t) === prop.id);
          const cabTotal = tropasDelProp.reduce((s, t) => s + (t.cabActual ?? t.cab), 0);
          const kgTotal  = tropasDelProp.reduce((s, t) => s + kgDevengados(t, null), 0);
          return (
            <button key={prop.id} onClick={() => setPropSelec(prop.id)}
              className="w-full text-left bg-white rounded-3xl border-2 border-emerald-200 hover:border-emerald-400 hover:shadow-md p-4 transition-all group">
              <div className="flex items-center gap-3">
                <div className="w-12 h-12 rounded-full bg-emerald-700 text-white font-black text-lg flex items-center justify-center group-hover:scale-105 transition-transform">
                  {prop.nombre.slice(0,2).toUpperCase()}
                </div>
                <div className="flex-1">
                  <p className="font-black text-slate-800 text-base">👤 {prop.nombre}</p>
                  <p className="text-xs text-slate-500">{cabTotal} cab · {tropasDelProp.length} tropas</p>
                  <p className="text-xs text-emerald-600 font-semibold">{fmtN(Math.round(kgTotal))} kg nov devengados</p>
                </div>
                <div className="text-right">
                  <p className="text-xs text-slate-400">devengado</p>
                  <p className="font-black text-emerald-700 text-lg">{fmtPesos(kgTotal * precioNov)}</p>
                  <p className="text-xs text-slate-400 group-hover:text-emerald-600 transition-colors">Ver tropas →</p>
                </div>
              </div>
            </button>
          );
        })}

        {terceros.length === 0 && (
          <div className="text-center py-10 text-slate-400">
            <p className="text-3xl mb-2">👤</p>
            <p className="text-sm">Sin propietarios. Agregá uno primero.</p>
          </div>
        )}

        <button onClick={() => setModal("tercero")}
          className="w-full py-3 rounded-2xl border-2 border-dashed border-slate-300 text-slate-500 font-black text-sm hover:bg-slate-50 transition-all">
          + Agregar propietario
        </button>

        {stockPropio && (
          <div className="rounded-3xl border-2 border-slate-200 bg-slate-50 p-4">
            <p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-3">📦 Stock propio (referencia)</p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {[
                ["Vacas propias", stockPropio.cria?.vacas ?? 0, "text-emerald-700"],
                ["Vaquillonas", stockPropio.cria?.vaquillonas ?? 0, "text-emerald-600"],
                ["Terneros al pie", stockPropio.cria?.ternerosNoDestetados ?? 0, "text-amber-700"],
                ["Toros propios", stockPropio.cria?.toros ?? 0, "text-sky-700"],
                ["Recría propia", (stockPropio.recria?.ternerosLiquidaMachos ?? 0) + (stockPropio.recria?.novillos ?? 0), "text-violet-700"],
                ["Terminación", (stockPropio.terminacion?.novillosCampo ?? 0) + (stockPropio.terminacion?.novillosFeedlot ?? 0), "text-orange-700"],
              ].map(([lbl, val, col]) => (
                <div key={lbl} className="bg-white rounded-xl border border-slate-200 p-2.5 text-center">
                  <p className="text-xs text-slate-400">{lbl}</p>
                  <p className={"font-black text-base " + col}>{val} cab</p>
                </div>
              ))}
            </div>
            <div className="mt-3 pt-3 border-t border-slate-200 flex justify-between text-sm font-black">
              <span className="text-slate-600">Total campo completo</span>
              <span className="text-slate-800">
                {totalCabPastaje + ((stockPropio.cria?.vacas ?? 0) + (stockPropio.cria?.vaquillonas ?? 0) + (stockPropio.cria?.ternerosNoDestetados ?? 0) + (stockPropio.cria?.toros ?? 0) + (stockPropio.recria?.ternerosLiquidaMachos ?? 0) + (stockPropio.recria?.novillos ?? 0) + (stockPropio.terminacion?.novillosCampo ?? 0) + (stockPropio.terminacion?.novillosFeedlot ?? 0))} cab
              </span>
            </div>
          </div>
        )}
      </div>
    );
  };


  // ── Vista Eventos ─────────────────────────────────────────────────────────
  const VistaEventos = () => {
    const eventos = periodos
      .filter(p => p.tipo === "evento" || p.tipo === "egreso")
      .sort((a, b) => new Date(b.fecha || b.fechaEgreso) - new Date(a.fecha || a.fechaEgreso));
    const TIPO_CFG = {
      "servicio-verano": { color: "bg-sky-100 text-sky-700",        dot: "#0ea5e9", label: "Serv. verano" },
      "servicio-otoño":  { color: "bg-amber-100 text-amber-700",    dot: "#f59e0b", label: "Serv. otoño"  },
      destete:           { color: "bg-emerald-100 text-emerald-700", dot: "#10b981", label: "Destete"      },
      mortandad:         { color: "bg-red-100 text-red-700",         dot: "#ef4444", label: "Mortandad"    },
      egreso:            { color: "bg-orange-100 text-orange-700",   dot: "#f97316", label: "Egreso"       },
      otro:              { color: "bg-slate-100 text-slate-600",     dot: "#94a3b8", label: "Evento"       },
    };
    return (
      <div className="space-y-3">
        <div className="flex justify-end gap-2 flex-wrap">
          <button onClick={() => setModal("egresos")}
            className="flex items-center gap-2 px-4 py-2 rounded-xl bg-emerald-600 text-white font-black text-xs shadow-md hover:bg-emerald-700 transition-all active:scale-95">
            ➖ Sacar animales
          </button>
          <button onClick={() => setModal("evento")}
            className="flex items-center gap-2 px-4 py-2 rounded-xl font-black text-xs transition-all active:scale-95" style={{ background: "#fff", border: "1px solid #C9D6CC", color: "#163D44" }}>
            📋 Otro evento
          </button>
        </div>
        {eventos.length === 0 && (
          <div className="text-center py-10 text-slate-400"><p className="text-3xl mb-2">📋</p><p className="text-sm">Sin eventos registrados aún</p></div>
        )}
        {eventos.map(ev => {
          const cfg = TIPO_CFG[ev.tipo] ?? TIPO_CFG.otro;
          const fecha = ev.fecha || ev.fechaEgreso;
          return (
            <div key={ev.id} className="bg-white rounded-2xl border border-slate-200 p-3.5 flex gap-3 shadow-sm">
              <div style={{ width: 10, height: 10, borderRadius: "50%", background: cfg.dot, marginTop: 4, flexShrink: 0 }} />
              <div className="flex-1">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${cfg.color}`}>{cfg.label}</span>
                    <p className="font-black text-slate-800 text-sm mt-1">{ev.tropaOrigen}</p>
                  </div>
                  <span className="text-xs text-slate-400 whitespace-nowrap">{fmtFecha(fecha)}</span>
                </div>
                {ev.cab > 0 && <p className="text-xs text-slate-500 mt-1">{ev.cab} cab</p>}
                {ev.tipo === "egreso" && (
                  <div className="mt-1.5 flex gap-3 text-xs">
                    <span className="text-emerald-700 font-bold">{fmtN(ev.kgDevengados)} kg nov</span>
                    <span className="text-slate-500">{fmtK1(ev.pesosDevengados)} · {ev.diasEstadia} días</span>
                  </div>
                )}
                {ev.obs && <p className="text-xs text-slate-400 italic mt-1">{ev.obs}</p>}
              </div>
              <button onClick={() => { if (!window.confirm("¿Eliminar este evento?")) return; setPeriodos(prev => prev.filter(p => p.id !== ev.id)); }}
                className="text-xs text-slate-300 hover:text-red-500 font-black transition-colors self-start mt-1">✕</button>
            </div>
          );
        })}
      </div>
    );
  };

  // ── Vista Cobros ──────────────────────────────────────────────────────────
  // Lógica: el cobro siempre es por período (trim/sem/anual/fecha libre).
  // Al liquidar un período se calcula por tropa:
  //   cab_actuales × kg/mes × días_en_período ÷ 30
  //   + tramos de egresos que cayeron dentro del período (pro-rateados)
  // El último corte de cobro queda guardado en cada tropa como "ultimoCobro".
  const VistaCobros = () => {
    // propCobro elevado a PastajeCampo — se inicializa al primer propietario si está null
    const propCobroActivo = propCobro ?? terceros[0]?.id ?? null;

    // Tropas del propietario seleccionado — usa dueñoDe: las huérfanas (terceroId
    // inválido) caen al primer propietario, igual que en el resto de la app.
    const tropasDelProp = tropas.filter(t => dueñoDe(t) === propCobroActivo);

    const calcLiquidacion = (fHasta) => {
      return tropasDelProp.map(tropa => {
        // Devenga desde el último corte (o el ingreso). Si esa fecha es igual o posterior al corte,
        // la tropa no tiene días en este período: ya se cobró hasta acá o entró después.
        // (Antes se reemplazaba por la fecha más antigua del campo y se volvía a cobrar el período.)
        const desde = tropa.ultimoCobro || tropa.fechaIngreso || fechaDesdeAuto;
        const enPeriodo = desde < fHasta;
        const kgMes = precios[tropa.cat] ?? 6;
        const cabActual = tropa.cabActual ?? tropa.cab;
        const tramosEgreso = tropa.tramosEgreso || [];

        // Tramos de egresos que cayeron dentro de [desde, fHasta].
        // Cada tramo ya tiene guardado su kgTramo = cab × kgMes × diasDesdeCorte ÷ 30
        // (calculado al momento del egreso, con los días exactos que estuvo esa cantidad).
        const tramosEnPeriodo = tramosEgreso.filter(te =>
          te.fecha >= desde && te.fecha <= fHasta
        );
        const kgTramos = tramosEnPeriodo.reduce((s, te) => s + (te.kgTramo ?? 0), 0);

        // Cada tramoEgreso ya cubre SOLO las cabezas que se fueron, con sus días exactos
        // (desde el corte hasta su salida). Las que quedan estuvieron TODO el período,
        // así que cobran desde `desde` hasta `fHasta`, sin descontar por los egresos.
        const diasRestantes = diasEntre(desde, fHasta);
        const kgRestantes = cabActual > 0 ? cabActual * kgMes * (diasRestantes / 30) : 0;

        const kgTotal = Math.round((kgTramos + kgRestantes) * 10) / 10;
        const diasTotalesPeriodo = diasEntre(desde, fHasta);


        // ── Suplemento ──────────────────────────────────────────────────────
        const { kgSup, pesosSup, diasConSup, detallesMes } = calcSuplemento(tropa, desde, fHasta);

        return {
          tropaId: tropa.id,
          origen: tropa.origen,
          cat: tropa.cat,
          grupoCobro: tropa.grupoCobro,
          cabIniciales: tropa.cab,
          cabActual,
          desde,
          hasta: fHasta,
          enPeriodo,
          diasTotalesPeriodo,
          tramosEnPeriodo,
          kgTramos: Math.round(kgTramos * 10) / 10,
          kgRestantes: Math.round(kgRestantes * 10) / 10,
          kgTotal,
          pesos: Math.round(kgTotal * precioNov),
          // suplemento discriminado
          kgSup:    Math.round(kgSup * 10) / 10,
          pesosSup: Math.round(pesosSup),
          diasConSup: diasConSup ?? 0,
          detallesMes: detallesMes ?? [],
          supActivo: (tropa.suplemento?.activo) ?? false,
          supKgDia: tropa.suplemento?.kgDia ?? 0,
          supPrecio: tropa.suplemento?.precioPorKg ?? 0,
          // total general = pastaje + suplemento
          totalPesos: Math.round(kgTotal * precioNov) + Math.round(pesosSup),
        };
      }).filter(l => l.enPeriodo && (l.cabActual > 0 || l.kgTotal > 0 || l.kgSup > 0));
    };

    const preview       = calcLiquidacion(fechaHastaEfectiva);
    // Tropas con animales que NO entran en este corte (ya cobradas hasta esta fecha o ingresadas después)
    const fueraDelCorte = tropasDelProp.filter(t =>
      (t.cabActual ?? t.cab) > 0 && (t.ultimoCobro || t.fechaIngreso || fechaDesdeAuto) >= fechaHastaEfectiva);
    // Agrupa las líneas de la liquidación por grupo de cobro (Vacas, Terneros/as, Toros)
    const agruparPorCat = (arr) => {
      const map = {};
      arr.forEach(l => {
        const gk = grupoCobroDe(l);
        if (!map[gk]) map[gk] = { cat: gk, tropaId: gk, origen: GRUPO_COBRO_LABEL[gk] || gk, cabActual: 0, cab: 0, kgTotal: 0, pesos: 0, kgSup: 0, pesosSup: 0, totalPesos: 0, desde: l.desde, desdeMax: l.desde, nTropas: 0, diasTotalesPeriodo: 0 };
        const g = map[gk];
        g.cabActual += l.cabActual || 0; g.cab += l.cabActual || 0;
        g.kgTotal += l.kgTotal || 0; g.pesos += l.pesos || 0;
        g.kgSup += l.kgSup || 0; g.pesosSup += l.pesosSup || 0; g.totalPesos += l.totalPesos || 0;
        if (l.desde && l.desde < g.desde) g.desde = l.desde;
        if (l.desde && l.desde > g.desdeMax) g.desdeMax = l.desde;
        g.nTropas += 1;
        g.cabSalidos = (g.cabSalidos || 0) + (l.tramosEnPeriodo || []).reduce((s, te) => s + (te.cab || 0), 0);
        g.hasta = l.hasta;
        // Detalle de días: agrupa las tropas del grupo por cantidad de días devengados
        if (!g._dias) g._dias = {};
        const addBucket = (dias, cab, kg, pesos, nombre, salio) => {
          if (!cab && !kg) return;
          const key = (salio ? "s" : "q") + Math.round(dias || 0);
          if (!g._dias[key]) g._dias[key] = { dias: Math.round(dias || 0), cab: 0, tropas: 0, desde: l.desde, kg: 0, pesos: 0, nombres: [], salio: !!salio };
          g._dias[key].cab += cab || 0;
          g._dias[key].tropas += 1;
          g._dias[key].kg += kg || 0;
          g._dias[key].pesos += pesos || 0;
          if (nombre) g._dias[key].nombres.push({ origen: nombre, cab: cab || 0, kg: kg || 0, salio: !!salio });
        };
        // Los que siguen en el campo
        addBucket(l.diasTotalesPeriodo, l.cabActual, l.kgRestantes, Math.round((l.kgRestantes || 0) * precioNov), l.origen, false);
        // Los que salieron dentro del período: su propio tramo de días
        (l.tramosEnPeriodo || []).forEach(te => {
          addBucket(te.dias, te.cab, te.kgTramo, Math.round((te.kgTramo || 0) * precioNov), l.origen, true);
        });
        g.diasTotalesPeriodo = Math.max(g.diasTotalesPeriodo, l.diasTotalesPeriodo || 0);
      });
      const orden = { vacas: 0, jovenes: 1, toros: 2 };
      return Object.values(map).map(g => ({ ...g, diasDetalle: Object.values(g._dias || {}).map(d => ({ ...d, kg: Math.round(d.kg * 10) / 10, pesos: Math.round(d.pesos) })).sort((a, b) => b.dias - a.dias), kgTotal: Math.round(g.kgTotal * 10) / 10, pesos: Math.round(g.pesos), kgSup: Math.round(g.kgSup * 10) / 10, pesosSup: Math.round(g.pesosSup), totalPesos: Math.round(g.totalPesos) })).sort((a, b) => (orden[a.cat] ?? 9) - (orden[b.cat] ?? 9));
    };
    const previewPorCat = agruparPorCat(preview);
    // Animales que salieron dentro del período: se cobran sus días y se listan en el comprobante
    const egresosDe = (arr) => arr.flatMap(l => (l.tramosEnPeriodo || []).map(te => ({
      origen: l.origen, cat: l.cat, grupo: grupoCobroDe(l),
      cab: te.cab || 0, fecha: te.fecha, desde: te.desdeCorte || l.desde, dias: te.dias || 0,
      kg: Math.round((te.kgTramo || 0) * 10) / 10,
      pesos: Math.round((te.kgTramo || 0) * precioNov),
      motivo: te.motivo || "", obs: te.obs || "",
    }))).sort((a, b) => (a.fecha > b.fecha ? 1 : -1));
    const egresosPreview = egresosDe(preview);
    const egCab = egresosPreview.reduce((s, e) => s + e.cab, 0);
    const egKg  = egresosPreview.reduce((s, e) => s + e.kg, 0);
    const egPesos = egresosPreview.reduce((s, e) => s + e.pesos, 0);
    const kgPreview     = preview.reduce((s, l) => s + l.kgTotal, 0);
    const pesosPreview  = preview.reduce((s, l) => s + l.pesos, 0);
    const supPreview    = preview.reduce((s, l) => s + l.pesosSup, 0);
    const totalPreview  = pesosPreview + supPreview;
    // Saldo a cuenta del propietario: crédito se descuenta (hasta cubrir el total), deuda se suma entera.
    const saldoKgProp = saldoKgDe(propCobroActivo);
    let ajusteKg = 0, ajustePesos = 0;
    if (aplicarSaldo && saldoKgProp !== 0 && totalPreview > 0 && precioNov > 0) {
      if (saldoKgProp > 0) {
        const valor = saldoKgProp * precioNov;
        if (valor >= totalPreview) { ajustePesos = Math.round(totalPreview); ajusteKg = totalPreview / precioNov; }
        else { ajustePesos = Math.round(valor); ajusteKg = saldoKgProp; }
      } else { ajusteKg = saldoKgProp; ajustePesos = Math.round(saldoKgProp * precioNov); }
    }
    const aPagarPreview  = Math.round(totalPreview - ajustePesos);
    const saldoKgDespues = Math.round((saldoKgProp - ajusteKg) * 100) / 100;

    // Cobros ya cerrados — filtrados por propietario
    // eslint-disable-next-line eqeqeq
    const cobrados   = periodos.filter(p => p.tipo === "cobro-periodo" && (p.propietarioId != null ? p.propietarioId : terceros[0]?.id) == propCobroActivo);
    const pendientes = cobrados.filter(p => p.estado === "pendiente");
    const pagados    = cobrados.filter(p => p.estado === "pagado");
    const kgPend = pendientes.reduce((s, p) => s + (p.kgTotal ?? 0), 0);
    const kgPag  = pagados.reduce((s, p) => s + (p.kgTotal ?? 0), 0);
    const pesosPend = pendientes.reduce((s, p) => s + (p.aPagar ?? p.totalPesos ?? p.pesos ?? 0), 0);   // lo que falta cobrar (ya con saldo a cuenta)
    const pesosPag  = pagados.reduce((s, p) => s + (p.totalPesos ?? p.pesos ?? 0), 0);                   // valor del pastaje ya cobrado

    const confirmarLiquidacion = () => {
      if (preview.length === 0) { toast("No hay kg a liquidar en este período", "warn"); return; }
      // Detalle del suplemento del período: kg por mes + $/kg (agregado de las tropas)
      const supDetalle = (() => {
        const porMes = {}; let precioKg = 0, totalKg = 0, totalPesos = 0;
        tropasDelProp.forEach(t => {
          const s = calcSuplemento(t, t.ultimoCobro || t.fechaIngreso, fechaHastaEfectiva);
          if (!s.kgSup || s.kgSup <= 0) return;
          const cab = t.cabActual ?? t.cab;
          totalKg += s.kgSup; totalPesos += s.pesosSup;
          if (t.suplemento?.precioPorKg) precioKg = t.suplemento.precioPorKg;
          (s.detallesMes || []).forEach(dm => { porMes[dm.mes] = (porMes[dm.mes] || 0) + cab * dm.kgTotal; });
        });
        const meses = Object.keys(porMes).map(Number).sort((a, b) => a - b).map(m => ({ label: MESES_LABELS[m - 1], kg: Math.round(porMes[m] * 10) / 10 }));
        return totalKg > 0 ? { totalKg: Math.round(totalKg * 10) / 10, totalPesos: Math.round(totalPesos), precioKg, meses } : null;
      })();
      // Crear el registro de cobro
      const tropasSnapshot = tropasDelProp.map(t => ({ id: t.id, ultimoCobroPrev: t.ultimoCobro ?? null, tramosEgresoPrev: t.tramosEgreso || [] }));
      const nuevoCobro = {
        id: Date.now(), tipo: "cobro-periodo", anoGanadero,
        propietarioId: propCobroActivo,
        modo: modoCobro, fechaDesde: preview.reduce((m, l) => (!m || (l.desde && l.desde < m) ? l.desde : m), null) || fechaDesdeAuto, fechaHasta: fechaHastaEfectiva,
        lineas: previewPorCat,
        kgTotal: Math.round(kgPreview * 10) / 10,
        precioNov, pesos: pesosPreview,
        pesosSup: supPreview,
        supDetalle,
        egresos: egresosPreview,
        totalPesos: totalPreview,
        estado: (ajusteKg > 0 && aPagarPreview <= 0) ? "pagado" : "pendiente",
        ...((ajusteKg > 0 && aPagarPreview <= 0) ? { fechaPago: hoy, montoPagado: 0, saldadoConCuenta: true } : {}),
        fechaCreacion: hoy,
        tropasSnapshot,
        aPagar: aPagarPreview,
        cuenta: ajusteKg ? { saldoKgAntes: saldoKgProp, kgAplicados: Math.round(ajusteKg * 10000) / 10000, pesosAplicados: ajustePesos, indice: precioNov, saldoKgDespues } : null,
      };
      setPeriodos(prev => [...prev, nuevoCobro, ...(ajusteKg ? [{
        id: nuevoCobro.id + 1, tipo: "cuenta", subtipo: "aplicado", propietarioId: propCobroActivo, fecha: hoy,
        kg: -Math.round(ajusteKg * 10000) / 10000, pesos: -ajustePesos, indice: precioNov, cobroId: nuevoCobro.id,
        nota: (ajusteKg > 0 ? "Descontado en el cobro al " : "Sumado al cobro al ") + fmtFecha(fechaHastaEfectiva),
      }] : [])]);
      // Actualizar ultimoCobro en cada tropa = la fecha de corte. diasEntre no cuenta el día de corte,
      // así que el próximo período arranca ese mismo día: los períodos se encadenan sin perder ni repetir días
      // (antes se guardaba el día siguiente y se perdía un día de pastaje en cada cobro).
      const fechaSiguiente = fechaHastaEfectiva;
      setTropas(prev => prev.map(t => {
        const linea = preview.find(l => l.tropaId === t.id);
        if (!linea) return t;
        return {
          ...t,
          ultimoCobro: fechaSiguiente,
          tramosEgreso: (t.tramosEgreso || []).filter(te => te.fecha > fechaHastaEfectiva),
        };
      }));
      setShowLiquidar(false);
      if (ajusteKg > 0 && aPagarPreview <= 0) {
        setExpandPag(true);
        toast(`✅ Cobro de ${fmtPesos(totalPreview)} saldado con el saldo a favor${saldoKgDespues > 0.01 ? " · le quedan " + fmtKg1(saldoKgDespues) + " kg nov a favor" : ""}`, "success");
      } else
      toast(`✅ Liquidación: ${fmtN(Math.round(kgPreview))} kg pastaje + ${fmtPesos(supPreview)} suplemento = ${fmtPesos(totalPreview)} total${ajustePesos ? " · a pagar " + fmtPesos(aPagarPreview) : ""}${saldoKgDespues > 0.01 ? " · quedan " + fmtKg1(saldoKgDespues) + " kg a favor" : ""}`, "success");
    };

    // Anular un cobro: restaura el devengado de las tropas al estado anterior y lo elimina.
    const anularCobro = (c) => {
      // Un cobro anterior cargado a mano nunca tocó las tropas: anularlo solo borra el registro
      if (!c.manual) setTropas(prev => prev.map(t => {
        if (Array.isArray(c.tropasSnapshot)) {
          const snap = c.tropasSnapshot.find(s => String(s.id) === String(t.id));
          if (!snap) return t;                       // tropa que no estaba en ese cobro: no se toca
          const prevDesde = snap.ultimoCobroPrev ?? null;
          const base = prevDesde || t.fechaIngreso;
          const kgMes = precios[t.cat] ?? 6;
          const clave = (te) => [te.fecha, te.cab, te.motivo, te.kgTramo, te.desdeCorte].join("|");
          const enSnap = new Set((snap.tramosEgresoPrev || []).map(clave));
          // Salidas cargadas DESPUÉS del cobro: se calcularon desde ese corte. Al anularlo, sus días
          // tienen que contar desde el corte anterior → se recalculan (si no, se perdían o se borraban).
          const nuevos = (t.tramosEgreso || []).filter(te => !enSnap.has(clave(te))).map(te => {
            if (!base || te.desdeCorte !== t.ultimoCobro) return te;
            const dias = diasEntre(base, te.fecha);
            return { ...te, desdeCorte: base, dias, kgTramo: Math.round((te.cab || 0) * kgMes * (dias / 30) * 10) / 10 };
          });
          return { ...t, ultimoCobro: prevDesde, tramosEgreso: [...(snap.tramosEgresoPrev || []), ...nuevos] };
        }
        const esDelCobro = c.propietarioId ? dueñoDe(t) === c.propietarioId : true;
        if (esDelCobro && c.fechaDesde && (!t.ultimoCobro || t.ultimoCobro >= c.fechaDesde)) {
          const restaurar = (c.fechaDesde > (t.fechaIngreso || "")) ? c.fechaDesde : null;
          return { ...t, ultimoCobro: restaurar };
        }
        return t;
      }));
      setPeriodos(prev => prev.filter(p => p.id !== c.id && !(p.tipo === "cuenta" && p.cobroId === c.id)));
      toast("Cobro anulado — devengado restaurado", "success");
    };


    const marcarPagado = (id) => {
      setPeriodos(prev => prev.map(p => p.id === id ? { ...p, estado: "pagado", fechaPago: hoy } : p));
      toast("✅ Cobro marcado como pagado", "success");
    };

    const MODO_LABELS = { trimestral: "Trimestral", semestral: "Semestral", anual: "Anual", fecha: "Fecha específica" };

    // ── Generador de imagen PNG del cobro ─────────────────────────────────────
    const generarImagenCobro = (cobro) => {
      const canvas = document.createElement("canvas");
      const W = 800, padding = 40;
      const lineas = cobro.lineas ?? [];
      const tieneSuplemento = (cobro.pesosSup ?? 0) > 0;
      const supDet = cobro.supDetalle;
      const extraDias = lineas.reduce((s, l) => s + ((l.diasDetalle || []).length > 1 ? 16 + l.diasDetalle.reduce((a, d) => a + 17 + ((d.nombres || []).length > 1 ? d.nombres.length * 14 : 0), 0) : 0), 0);
      const egs = cobro.egresos || [];
      const H = 320 + lineas.length * 72 + extraDias + (tieneSuplemento ? 160 : 120) + (supDet ? 70 + supDet.meses.length * 26 : 0) + (egs.length ? 80 + egs.length * 36 : 0) + (cobro.cuenta && Math.abs(cobro.cuenta.kgAplicados || 0) > 0 ? ((cobro.cuenta.saldoKgDespues || 0) > 0.01 ? 176 : 118) : 0);
      const SCALE = 3; // alta resolución: se comparte sin pixelarse
      canvas.width = W * SCALE; canvas.height = H * SCALE;
      canvas.style.width = W + "px"; canvas.style.height = H + "px";
      const ctx = canvas.getContext("2d");
      ctx.scale(SCALE, SCALE);

      let canvasFinal = null;   // la imagen recortada a lo que realmente se dibujó
      const doDownload = () => {
        const link = document.createElement("a");
        link.download = `pastaje_${cobro.fechaHasta}.png`;
        link.href = (canvasFinal || canvas).toDataURL("image/png");
        link.click();
        toast("📥 Imagen descargada", "success");
      };

      const dibujar = (logoImg) => {
        // ── Fondo general ────────────────────────────────────────────────
        ctx.fillStyle = "#F4F7F3";
        ctx.fillRect(0, 0, W, H);

        // ── Header blanco con logo (altura 90) ───────────────────────────
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, W, 90);

        // Línea divisoria sutil
        ctx.strokeStyle = "#E6EBE5";
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, 90); ctx.lineTo(W, 90); ctx.stroke();

        // Logo centrado verticalmente en la franja blanca
        if (logoImg) {
          const logoH = 58, logoW = logoH * (logoImg.naturalWidth / logoImg.naturalHeight);
          ctx.drawImage(logoImg, padding, 16, logoW, logoH);
        }

        // Texto derecha del header
        ctx.textAlign = "right";
        ctx.fillStyle = "#163D44";
        ctx.font = "800 12px 'Plus Jakarta Sans', system-ui, sans-serif";
        ctx.fillText("GESTIÓN GANADERA PROFESIONAL", W - padding, 40);
        ctx.fillStyle = "#9AA7A0";
        ctx.font = "11px system-ui, sans-serif";
        ctx.fillText("soypekun.vercel.app", W - padding, 58);
        ctx.fillStyle = "#66767B";
        ctx.font = "11px system-ui, sans-serif";
        ctx.fillText(`Generado: ${fmtFecha(cobro.fechaCreacion ?? cobro.fechaHasta)}`, W - padding, 76);
        ctx.textAlign = "left";

        // ── Banda teal — título ──────────────────────────────────────────
        const bandGrad = ctx.createLinearGradient(0, 90, W, 160);
        bandGrad.addColorStop(0, "#1E5059");
        bandGrad.addColorStop(0.55, "#163D44");
        bandGrad.addColorStop(1, "#0F2E34");
        ctx.fillStyle = bandGrad;
        ctx.fillRect(0, 90, W, 70);

        // Título
        ctx.fillStyle = "#ffffff";
        ctx.font = "700 24px 'Space Grotesk', system-ui, sans-serif";
        ctx.fillText("Liquidación de Pastaje", padding, 128);

        // Fecha corte
        ctx.fillStyle = "#46C266";
        ctx.font = "14px system-ui, sans-serif";
        ctx.fillText(`Corte al ${fmtFecha(cobro.fechaHasta)}`, padding, 150);

        // Propietario
        const prop = terceros.find(t => t.id == cobro.propietarioId);
        if (prop) {
          ctx.fillStyle = "#9FC4C2";
          ctx.textAlign = "right";
          ctx.font = "bold 14px system-ui, sans-serif";
          ctx.fillText(`👤 ${prop.nombre}`, W - padding, 128);
          ctx.textAlign = "left";
        }

        // ── Info de configuración ─────────────────────────────────────────
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 160, W, 36);
        ctx.fillStyle = "#5A6B6E";
        ctx.font = "13px system-ui, sans-serif";
        ctx.fillText(`Índice novillo: $${fmtN(cobro.precioNov)}/kg`, padding, 183);

        // ── Tabla header ──────────────────────────────────────────────────
        ctx.fillStyle = "#163D44";
        ctx.fillRect(0, 196, W, 28);
        ctx.fillStyle = "#9FC4C2";
        ctx.font = "bold 11px system-ui, sans-serif";
        ctx.fillText("TROPA / ORIGEN", padding + 8, 215);
        ctx.textAlign = "right";
        ctx.fillText("KG NOV", W - padding - 120, 215);
        ctx.fillText("MONTO", W - padding - 8, 215);
        ctx.textAlign = "left";

        // ── Filas de tropas ───────────────────────────────────────────────
        let y = 224;
        lineas.forEach((l, i) => {
          const detD = (l.diasDetalle || []).length > 1 ? l.diasDetalle : null;
          const rowH = 68 + (detD ? 16 + detD.reduce((a, d) => a + 17 + ((d.nombres || []).length > 1 ? d.nombres.length * 14 : 0), 0) : 0);
          ctx.fillStyle = i % 2 === 0 ? "#F4F7F3" : "#ffffff";
          ctx.fillRect(0, y, W, rowH);

          // Borde izquierdo de color
          ctx.fillStyle = "#2F9D4E";
          ctx.fillRect(0, y, 3, rowH);

          ctx.fillStyle = "#163049";
          ctx.font = "bold 15px system-ui, sans-serif";
          ctx.fillText(l.origen, padding + 8, y + 20);

          ctx.fillStyle = "#66767B";
          ctx.font = "12px system-ui, sans-serif";
          ctx.fillText(
            (l.desdeMax && l.desde && l.desdeMax !== l.desde)
              ? `${l.cabActual} cab${l.cabSalidos ? " (+" + l.cabSalidos + " salieron)" : ""} · ${l.nTropas} tropas · ingresos ${fmtFecha(l.desde)} a ${fmtFecha(l.desdeMax)}`
              : `${l.cabActual} cab${l.cabSalidos ? " (+" + l.cabSalidos + " salieron)" : ""} · ${l.diasTotalesPeriodo} días · desde ${fmtFecha(l.desde)}`,
            padding + 8, y + 38);

          if (l.tramosEnPeriodo?.length > 0) {
            ctx.fillStyle = "#C2620E";
            ctx.font = "11px system-ui, sans-serif";
            ctx.fillText("↑ " + l.tramosEnPeriodo.map(te => `Egreso ${fmtFecha(te.fecha)}: ${te.cab} cab`).join("  "), padding + 8, y + 56);
          }

          // Columna kg
          ctx.fillStyle = "#1F6E33";
          ctx.font = "700 14px 'Space Grotesk', system-ui, sans-serif";
          ctx.textAlign = "right";
          ctx.fillText(`${fmtN(l.kgTotal)} kg`, W - padding - 120, y + 22);

          if (l.supActivo && l.kgSup > 0) {
            ctx.fillStyle = "#B07A1E";
            ctx.font = "11px system-ui, sans-serif";
            ctx.fillText(`+${fmtN(l.kgSup)} sup`, W - padding - 120, y + 40);
          }

          // Columna monto
          ctx.fillStyle = "#163049";
          ctx.font = "700 15px 'Space Grotesk', system-ui, sans-serif";
          ctx.fillText(fmtPesos(l.pesos), W - padding - 8, y + 22);

          if (l.supActivo && l.kgSup > 0) {
            ctx.fillStyle = "#B07A1E";
            ctx.font = "11px system-ui, sans-serif";
            ctx.fillText(fmtPesos(l.pesosSup), W - padding - 8, y + 40);
          }

          ctx.textAlign = "left";
          if (detD) {
            let yd = y + 60;
            ctx.fillStyle = "#8A9A9E";
            ctx.font = "bold 10px system-ui, sans-serif";
            ctx.fillText("DISTINTOS DÍAS EN EL PERÍODO", padding + 8, yd);
            yd += 16;
            detD.forEach(d => {
              ctx.fillStyle = "#5A6B6E";
              ctx.font = "11px system-ui, sans-serif";
              ctx.fillText("• " + d.cab + " cab" + (d.salio ? " (salieron)" : "") + (d.tropas > 1 ? " (" + d.tropas + " tropas)" : ((d.nombres || [])[0] ? " · " + d.nombres[0].origen : "")) + " · desde " + fmtFecha(d.desde), padding + 16, yd);
              ctx.textAlign = "right";
              ctx.font = "bold 11px system-ui, sans-serif";
              ctx.fillStyle = "#1F6E33";
              ctx.fillText(fmtN(d.kg) + " kg", W - padding - 120, yd);
              ctx.fillStyle = "#5A6B6E";
              ctx.fillText(d.dias + " días", W - padding - 8, yd);
              ctx.textAlign = "left";
              yd += 17;
              if ((d.nombres || []).length > 1) {
                d.nombres.forEach(nb => {
                  ctx.fillStyle = "#A9B6B9";
                  ctx.font = "10px system-ui, sans-serif";
                  ctx.fillText("– " + nb.origen + " (" + nb.cab + " cab)", padding + 28, yd);
                  ctx.textAlign = "right";
                  ctx.fillText(fmtN(Math.round(nb.kg)) + " kg", W - padding - 120, yd);
                  ctx.textAlign = "left";
                  yd += 14;
                });
              }
            });
          }
          y += rowH;
        });

        // ── Separador ─────────────────────────────────────────────────────
        ctx.strokeStyle = "#E6EBE5";
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
        y += 2;

        // ── Animales que salieron en el período (a qué corresponden esos kg) ──
        if (egs.length) {
          const fit = (txt, maxW) => {
            let t = String(txt);
            if (ctx.measureText(t).width <= maxW) return t;
            while (t.length > 1 && ctx.measureText(t + "…").width > maxW) t = t.slice(0, -1);
            return t + "…";
          };
          const egBoxH = 78 + egs.length * 36;
          const totCab = egs.reduce((s, e) => s + (e.cab || 0), 0);
          const totKg  = egs.reduce((s, e) => s + (e.kg || 0), 0);
          ctx.fillStyle = "#FFF4EC";
          ctx.fillRect(0, y, W, egBoxH);
          ctx.fillStyle = "#B45309";
          ctx.font = "bold 13px system-ui, sans-serif";
          ctx.fillText("🚚 ANIMALES QUE SALIERON EN EL PERÍODO", padding, y + 26);
          ctx.textAlign = "right";
          ctx.fillText(totCab + " cab · " + fmtN(totKg) + " kg", W - padding, y + 26);
          ctx.textAlign = "left";
          let ye = y + 54;
          egs.forEach(e => {
            ctx.fillStyle = "#163049";
            ctx.font = "bold 13px system-ui, sans-serif";
            ctx.fillText(fit(e.cab + " cab · " + e.origen, W - padding * 2 - 200), padding + 8, ye);
            ctx.textAlign = "right";
            ctx.fillStyle = "#1F6E33";
            ctx.font = "700 13px 'Space Grotesk', system-ui, sans-serif";
            ctx.fillText(fmtN(e.kg) + " kg", W - padding - 120, ye);
            ctx.fillStyle = "#163049";
            ctx.fillText(fmtPesos(e.pesos), W - padding - 8, ye);
            ctx.textAlign = "left";
            ctx.fillStyle = "#8A6D52";
            ctx.font = "11px system-ui, sans-serif";
            ctx.fillText(fit(etiquetaMotivo(e.motivo) + " el " + fmtFecha(e.fecha) + " · estuvieron " + e.dias + " días (desde " + fmtFecha(e.desde) + ")" + (e.obs ? " · " + e.obs : ""), W - padding * 2 - 16), padding + 8, ye + 16);
            ye += 36;
          });
          ctx.fillStyle = "#A07850";
          ctx.font = "italic 10px system-ui, sans-serif";
          ctx.fillText("Estos kg ya están sumados en el total de cada categoría. Se cobran los días que estuvieron en el campo.", padding + 8, ye + 2);
          y += egBoxH;
          ctx.strokeStyle = "#E6EBE5"; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
        }

        // ── Detalle de suplemento (kg por mes + $/kg) ─────────────────────
        if (supDet) {
          const boxH = 44 + supDet.meses.length * 26;
          ctx.fillStyle = "#FFF8E8";
          ctx.fillRect(0, y, W, boxH);
          ctx.fillStyle = "#B8860B";
          ctx.font = "bold 13px system-ui, sans-serif";
          ctx.fillText("💊 SUPLEMENTO — " + fmtN(supDet.totalKg) + " kg" + (supDet.precioKg > 0 ? " · $" + fmtN(supDet.precioKg) + "/kg" : ""), padding, y + 26);
          ctx.textAlign = "right";
          ctx.fillStyle = "#8A6D12";
          ctx.font = "bold 13px system-ui, sans-serif";
          ctx.fillText(fmtPesos(supDet.totalPesos), W - padding, y + 26);
          ctx.textAlign = "left";
          let yy = y + 44;
          supDet.meses.forEach(mm => {
            ctx.fillStyle = "#9A7B1A";
            ctx.font = "13px system-ui, sans-serif";
            ctx.fillText("   " + mm.label, padding + 8, yy + 4);
            ctx.textAlign = "right";
            ctx.fillText(fmtN(mm.kg) + " kg", W - padding, yy + 4);
            ctx.textAlign = "left";
            yy += 26;
          });
          y += boxH;
          ctx.strokeStyle = "#E6EBE5"; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
        }

        // ── Saldo a cuenta aplicado (kg de novillo al índice del cobro) ──
        const cta = cobro.cuenta && Math.abs(cobro.cuenta.kgAplicados || 0) > 0 ? cobro.cuenta : null;
        if (cta) {
          const credito = cta.kgAplicados > 0;
          const queda = (cta.saldoKgDespues || 0) > 0.01;
          const idxCta = cta.indice || cobro.precioNov || 0;
          const saldoAntes = Math.abs(cta.saldoKgAntes ?? cta.kgAplicados);
          const boxH = queda ? 176 : 118;
          ctx.fillStyle = credito ? "#ECF6EF" : "#FBEAEA";
          ctx.fillRect(0, y, W, boxH);
          ctx.fillStyle = credito ? "#1F7A3D" : "#C23B3B";
          ctx.font = "bold 13px system-ui, sans-serif";
          ctx.fillText(credito ? "💵 SALDO A FAVOR DEL CLIENTE" : "⚠ SALDO ADEUDADO DEL PERÍODO ANTERIOR", padding, y + 26);
          // filas: saldo que tenía · total del período · descuento
          ctx.fillStyle = "#3D4E52";
          ctx.font = "13px system-ui, sans-serif";
          ctx.fillText(credito ? "Saldo a favor antes de este cobro" : "Saldo que adeudaba", padding + 8, y + 52);
          ctx.fillText("Total del período", padding + 8, y + 76);
          ctx.fillText((credito ? "− Se descuentan " : "+ Se suman ") + fmtKg1(Math.abs(cta.kgAplicados)) + " kg nov × $" + fmtN(idxCta) + "/kg", padding + 8, y + 100);
          ctx.textAlign = "right";
          ctx.font = "bold 13px system-ui, sans-serif";
          ctx.fillStyle = credito ? "#1F7A3D" : "#C23B3B";
          ctx.fillText(fmtKg1(saldoAntes) + " kg nov  (≈ " + fmtPesos(saldoAntes * idxCta) + ")", W - padding, y + 52);
          ctx.fillStyle = "#163049";
          ctx.fillText(fmtPesos(cobro.totalPesos ?? cobro.pesos), W - padding, y + 76);
          ctx.fillStyle = credito ? "#1F7A3D" : "#C23B3B";
          ctx.fillText((credito ? "−" : "+") + fmtPesos(Math.abs(cta.pesosAplicados)), W - padding, y + 100);
          ctx.textAlign = "left";
          if (queda) {
            // Recuadro destacado: lo que le queda a favor para el próximo cobro
            const bx = padding, by = y + 114, bw = W - padding * 2, bh = 50;
            ctx.fillStyle = "#D5EEDC";
            ctx.beginPath();
            if (ctx.roundRect) ctx.roundRect(bx, by, bw, bh, 10); else ctx.rect(bx, by, bw, bh);
            ctx.fill();
            ctx.strokeStyle = "#8FD0A0"; ctx.lineWidth = 1; ctx.stroke();
            ctx.fillStyle = "#1F7A3D";
            ctx.font = "bold 12px system-ui, sans-serif";
            ctx.fillText("QUEDA A FAVOR DEL CLIENTE", bx + 14, by + 22);
            ctx.fillStyle = "#5A6B6E";
            ctx.font = "11px system-ui, sans-serif";
            ctx.fillText("Se descuenta en el próximo cobro, al índice de ese día", bx + 14, by + 38);
            ctx.textAlign = "right";
            ctx.fillStyle = "#1F7A3D";
            ctx.font = "700 20px 'Space Grotesk', system-ui, sans-serif";
            ctx.fillText(fmtKg1(cta.saldoKgDespues) + " kg nov", bx + bw - 14, by + 24);
            ctx.fillStyle = "#5A6B6E";
            ctx.font = "11px system-ui, sans-serif";
            ctx.fillText("≈ " + fmtPesos(cta.saldoKgDespues * idxCta) + " al índice $" + fmtN(idxCta), bx + bw - 14, by + 40);
            ctx.textAlign = "left";
          }
          y += boxH;
        }

        const totalH = tieneSuplemento ? 90 : 72;
        const grad = ctx.createLinearGradient(0, y, W, y);
        grad.addColorStop(0, "#163D44");
        grad.addColorStop(1, "#0F2E34");
        ctx.fillStyle = grad;
        ctx.fillRect(0, y, W, totalH);

        // Borde superior
        ctx.strokeStyle = "#46C266";
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();

        ctx.fillStyle = "#9FC4C2";
        ctx.font = "bold 12px system-ui, sans-serif";
        ctx.fillText(cta ? "A PAGAR" : "TOTAL PERÍODO", padding, y + 22);

        ctx.fillStyle = "#BCD2D2";
        ctx.font = "16px system-ui, sans-serif";
        ctx.fillText(`${fmtN(cobro.kgTotal)} kg nov pastaje`, padding, y + 44);

        if (tieneSuplemento) {
          ctx.fillStyle = "#F4C152";
          ctx.font = "13px system-ui, sans-serif";
          ctx.fillText(`+ ${fmtPesos(cobro.pesosSup)} suplemento`, padding, y + 66);
        }

        // Monto total — grande a la derecha
        ctx.textAlign = "right";
        ctx.font = "700 34px 'Space Grotesk', system-ui, sans-serif";
        ctx.fillStyle = "#5BD67C";
        ctx.fillText(fmtPesos(cta ? (cobro.aPagar ?? cobro.totalPesos ?? cobro.pesos) : (cobro.totalPesos ?? cobro.pesos)), W - padding, y + (tieneSuplemento ? 52 : 46));
        if (cta && cta.kgAplicados > 0 && (cobro.aPagar ?? 1) <= 0) {
          ctx.fillStyle = "#9FE0B0";
          ctx.font = "bold 11px system-ui, sans-serif";
          ctx.fillText("✓ Cubierto con el saldo a favor", W - padding, y + (tieneSuplemento ? 72 : 64));
        }
        ctx.textAlign = "left";

        // ── Footer + recorte: H es una estimación por arriba; se corta el sobrante para no dejar un hueco al pie ──
        const altoUsado = Math.min(H, Math.ceil(y + totalH + 30));
        ctx.fillStyle = "#9AA7A0";
        ctx.font = "11px system-ui, sans-serif";
        ctx.fillText("SoyPekun · Gestión Ganadera Profesional · soypekun.vercel.app", padding, altoUsado - 10);
        if (altoUsado < H) {
          const recorte = document.createElement("canvas");
          recorte.width = W * SCALE; recorte.height = altoUsado * SCALE;
          recorte.getContext("2d").drawImage(canvas, 0, 0, W * SCALE, altoUsado * SCALE, 0, 0, W * SCALE, altoUsado * SCALE);
          canvasFinal = recorte;
        }

        doDownload();
      };

      // Cargar logo y dibujar
      const logoImg = new Image();
      logoImg.onload = () => dibujar(logoImg);
      logoImg.onerror = () => dibujar(null);
      logoImg.src = `data:image/png;base64,${LOGO_B64}`;
    }; // end generarImagenCobro

    const CobRow = ({ c }) => {
      const expand = expandId === c.id;
      return (
        <div className={`rounded-2xl border-2 space-y-2 overflow-hidden ${c.estado === "pagado" ? "border-emerald-200" : "border-amber-200"}`}>
          {/* Header */}
          <div className={`p-3.5 ${c.estado === "pagado" ? "bg-emerald-50" : "bg-amber-50"}`}>
            <div className="flex items-start justify-between gap-2">
              <div className="flex-1">
                <div className="flex items-center gap-2 flex-wrap mb-1.5">
                  <span className={`text-xs font-bold px-2 py-0.5 rounded-full border ${c.estado === "pagado" ? "bg-emerald-100 text-emerald-700 border-emerald-200" : "bg-amber-100 text-amber-700 border-amber-200"}`}>
                    {c.estado === "pagado" ? "✓ Cobrado" : "⏳ Pendiente"}
                  </span>
                  {c.propietarioId && (() => { const p = terceros.find(x => x.id === c.propietarioId); return p ? <span className="text-xs bg-slate-100 text-slate-700 px-2 py-0.5 rounded-full border border-slate-200 font-bold">👤 {p.nombre}</span> : null; })()}
                  <span className="text-xs bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full border border-slate-200 font-bold">{MODO_LABELS[c.modo] ?? c.modo ?? "—"}</span>
                </div>
                <p className="text-xs text-slate-500">{fmtFecha(c.fechaDesde)} → {fmtFecha(c.fechaHasta)}</p>
                <p className="text-xs text-slate-400 mt-0.5">{(c.lineas || []).reduce((s, l) => s + (l.nTropas || 1), 0)} tropas{(c.egresos || []).length ? " · " + c.egresos.reduce((s, e) => s + (e.cab || 0), 0) + " cab salieron" : ""} · nov ${fmtN(c.precioNov)}/kg</p>
                {c.estado === "pagado" && c.fechaPago && <p className="text-xs text-emerald-600 mt-0.5">pagado {fmtFecha(c.fechaPago)}{c.saldadoConCuenta ? " · saldado con saldo a favor" : (c.montoPagado != null ? " · recibido " + fmtPesos(c.montoPagado) : "")}</p>}
              </div>
              <div className="text-right shrink-0">
                <p className="font-black text-slate-800 text-xl">{fmtPesos(c.aPagar ?? c.totalPesos ?? c.pesos)}</p>
                {c.cuenta && Math.abs(c.cuenta.kgAplicados || 0) > 0 && (
                  <p className="text-[11px] font-bold" style={{ color: c.cuenta.kgAplicados > 0 ? "#1F7A3D" : "#C23B3B" }}>{c.cuenta.kgAplicados > 0 ? "a cuenta −" : "deuda ant. +"}{fmtPesos(Math.abs(c.cuenta.pesosAplicados))} · total {fmtPesos(c.totalPesos)}</p>
                )}
                {(c.cuenta?.saldoKgDespues || 0) > 0.01 && (
                  <p className="text-[11px] font-black" style={{ color: "#1F7A3D" }}>quedan {fmtKg1(c.cuenta.saldoKgDespues)} kg nov a favor</p>
                )}
                <p className="text-xs text-slate-400">{fmtN(c.kgTotal)} kg pastaje</p>
                {c.pesosSup > 0 && <p className="text-xs text-amber-600 font-bold">+ {fmtPesos(c.pesosSup)} sup.</p>}
              </div>
            </div>
            <div className="flex gap-2 mt-2">
              <button onClick={() => setExpandId(expand ? null : c.id)}
                className="flex-1 text-xs font-bold py-1.5 rounded-xl border border-slate-200 bg-white/80 text-slate-600 hover:bg-white transition-all">
                {expand ? "▾ Ocultar detalle" : "▸ Ver por tropa"}
              </button>
              <button onClick={() => generarImagenCobro(c)}
                className="px-4 text-xs font-black py-1.5 rounded-xl bg-sky-50 border border-sky-200 text-sky-700 hover:bg-sky-100 transition-all active:scale-95">
                📥 Imagen
              </button>
              {c.estado === "pendiente" && (
                <button onClick={() => { setPagoCtx({ modo: "cobro", cobroId: c.id, propietarioId: c.propietarioId ?? propCobroActivo }); setModal("pago"); }}
                  className="flex-1 text-xs font-black py-1.5 rounded-xl bg-emerald-500 text-white hover:bg-emerald-600 transition-all active:scale-95">
                  Marcar cobrado ✓
                </button>
              )}
              <button onClick={() => {
                if (!c.manual) {
                  const duenoC = c.propietarioId ?? terceros[0]?.id;
                  const posterior = periodos.find(p => p.tipo === "cobro-periodo" && !p.manual && p.id !== c.id
                    && String(p.propietarioId ?? terceros[0]?.id) === String(duenoC)
                    && ((p.fechaHasta || "") > (c.fechaHasta || "") || ((p.fechaHasta || "") === (c.fechaHasta || "") && p.id > c.id)));
                  if (posterior) { toast("Primero anulá el cobro más reciente (corte al " + fmtFecha(posterior.fechaHasta) + "). Se anulan del último al primero para no cobrar dos veces el mismo período.", "warn"); return; }
                }
                const tieneCta = periodos.some(p => p.tipo === "cuenta" && p.cobroId === c.id);
                if (!window.confirm("¿Anular este cobro?\n\nSe elimina el cobro Y se restaura el devengado (kg por cobrar) de las tropas al estado que tenían antes de generarlo." + (tieneCta ? "\n\nCuenta del cliente: se deshacen los movimientos de este cobro (el saldo que se había descontado vuelve a quedar a cuenta" + (c.estado === "pagado" ? " y se borra lo que registraste al cobrarlo" : "") + ")." : ""))) return;
                anularCobro(c);
              }}
                className="px-3 text-xs font-black py-1.5 rounded-xl bg-red-50 border border-red-200 text-red-600 hover:bg-red-100 transition-all active:scale-95">
                ↩ Anular
              </button>
            </div>
          </div>
          {/* Detalle por tropa */}
          {expand && c.lineas && (
            <div className="px-3.5 pb-3.5 space-y-1.5">
              <p className="text-xs font-black uppercase tracking-widest text-slate-400 mb-2">Detalle del cobro</p>
              {c.lineas.map((l, i) => {
                const col = CAT_COLORS[l.cat] ?? CAT_COLORS.vacas;
                return (
                  <div key={i} className={`rounded-xl border overflow-hidden ${col.bg} ${col.border}`}>
                    <div className="p-2.5">
                      <div className="flex items-center justify-between">
                        <span className={`font-black text-sm ${col.text}`}>{l.origen}</span>
                        <span className={`font-black text-sm ${col.text}`}>{fmtN(l.kgTotal)} kg pastaje · {fmtPesos(l.pesos)}</span>
                      </div>
                      <div className="flex gap-3 mt-1 text-xs text-slate-500 flex-wrap">
                        <span>{l.cabActual} cab{l.cabSalidos ? " · +" + l.cabSalidos + " salieron" : ""}</span>
                        <span>{fmtFecha(l.desde)} → {fmtFecha(l.hasta || c.fechaHasta)}</span>
                        <span>{l.diasTotalesPeriodo} días</span>
                        {l.tramosEnPeriodo?.length > 0 && (
                          <span className="text-orange-600 font-semibold">+ {l.tramosEnPeriodo.length} egreso(s)</span>
                        )}
                      </div>
                      {l.tramosEnPeriodo?.length > 0 && (
                        <div className="mt-1 space-y-0.5">
                          {l.tramosEnPeriodo.map((te, j) => (
                            <p key={j} className="text-xs text-orange-600 italic">
                              Egreso {fmtFecha(te.fecha)}: {te.cab} cab × {te.dias}d = {fmtN(te.kgTramo)} kg
                            </p>
                          ))}
                        </div>
                      )}
                    </div>
                    {l.supActivo && l.kgSup > 0 && (
                      <div className="bg-amber-50 border-t border-amber-200 px-2.5 py-2">
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-xs font-black text-amber-700">💊 Suplemento · {l.diasConSup} días</span>
                          <span className="font-black text-sm text-amber-700">{fmtPesos(l.pesosSup)}</span>
                        </div>
                        {l.detallesMes?.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {l.detallesMes.map((dm, j) => (
                              <span key={j} className="text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded-full border border-amber-200">
                                {dm.label}: {dm.kgDia}kg/d × {dm.dias}d
                              </span>
                            ))}
                          </div>
                        )}
                        <p className="text-xs text-amber-500 mt-1">{fmtN(l.kgSup)} kg × {fmtPesos(l.supPrecio)}/kg</p>
                      </div>
                    )}
                    {l.supActivo && l.kgSup > 0 && (
                      <div className="bg-slate-100 border-t border-slate-200 px-2.5 py-1.5 flex justify-between">
                        <span className="text-xs font-black text-slate-600">Total tropa</span>
                        <span className="font-black text-sm text-slate-800">{fmtPesos(l.totalPesos)}</span>
                      </div>
                    )}
                  </div>
                );
              })}
              {(c.egresos || []).length > 0 && (
                <div className=" p-2.5 mt-1" style={{ borderRadius: 12, background: "#FFF4EC", border: "1px solid #F5C9A4" }}>
                  <p className="text-xs font-black uppercase tracking-wider mb-1" style={{ color: "#B45309" }}>
                    🚚 Salieron en el período · {c.egresos.reduce((s, e) => s + (e.cab || 0), 0)} cab · {fmtN(c.egresos.reduce((s, e) => s + (e.kg || 0), 0))} kg
                  </p>
                  {c.egresos.map((e, j) => (
                    <div key={j} className="py-1" style={{ borderTop: j ? "1px dashed rgba(180,83,9,0.2)" : "none" }}>
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="flex-1 font-bold" style={{ color: "#163049" }}>{e.cab} cab · {e.origen}</span>
                        <span className="font-black" style={{ color: "#1F7A3D" }}>{fmtN(e.kg)} kg · {fmtPesos(e.pesos)}</span>
                      </div>
                      <p className="text-[11px]" style={{ color: "#8A6D52" }}>{etiquetaMotivo(e.motivo)} el {fmtFecha(e.fecha)} · {e.dias} días en el campo (desde {fmtFecha(e.desde)})</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      );
    };

    return (
      <div className="space-y-4">

        {/* Selector de propietario */}
        {terceros.length > 0 && (
          <div className="bg-white rounded-2xl border-2 border-slate-200 p-4">
            <p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-3">Propietario a cobrar</p>
            <div className="flex flex-wrap gap-2">
              {terceros.map(t => (
                <button key={t.id} onClick={() => setPropCobro(t.id)}
                  className={`flex items-center gap-2 px-4 py-2 rounded-xl font-black text-sm transition-all border-2 ${propCobroActivo === t.id ? "bg-emerald-700 text-white border-emerald-700 shadow-md" : "bg-white text-slate-600 border-slate-200 hover:border-emerald-300"}`}>
                  <span className="w-6 h-6 rounded-full bg-current/20 flex items-center justify-center text-xs">
                    {t.nombre.slice(0,2).toUpperCase()}
                  </span>
                  {t.nombre}
                </button>
              ))}
            </div>
            {propCobroActivo && (() => {
              const prop = terceros.find(x => x.id === propCobroActivo);
              const cabProp = tropasDelProp.reduce((s, t) => s + (t.cabActual ?? t.cab), 0);
              return prop ? <p className="text-xs text-slate-400 mt-2">{prop.nombre} · {cabProp} cab en campo · {tropasDelProp.length} tropas</p> : null;
            })()}
          </div>
        )}
        {propCobroActivo != null && (() => {
          const movs = movsCuentaDe(propCobroActivo);
          const s = saldoKgDe(propCobroActivo);
          const ver = movs.slice().reverse();
          return (
            <div className="bg-white rounded-2xl border-2 border-slate-200 p-4">
              <div className="flex items-start justify-between gap-3 flex-wrap">
                <div className="flex-1" style={{ minWidth: 200 }}>
                  <p className="text-xs font-black uppercase tracking-widest text-slate-500">💵 Cuenta del propietario</p>
                  {s > 0 && <p className="text-lg font-black mt-1" style={{ color: "#1F7A3D" }}>A favor del cliente: {fmtKg1(s)} kg nov</p>}
                  {s < 0 && <p className="text-lg font-black mt-1" style={{ color: "#C23B3B" }}>El cliente debe: {fmtKg1(-s)} kg nov</p>}
                  {s === 0 && <p className="text-sm font-bold text-slate-400 mt-1">Sin saldo a cuenta</p>}
                  {s !== 0 && <p className="text-xs text-slate-500 mt-0.5">≈ {fmtPesos(Math.abs(s) * precioNov)} al índice de hoy (${fmtN(precioNov)}/kg) · {s > 0 ? "se descuenta" : "se suma"} en el próximo cobro</p>}
                </div>
                <button onClick={() => { setPagoCtx({ modo: "anticipo", propietarioId: propCobroActivo }); setModal("pago"); }}
                  className="text-xs font-black px-3 py-2 shrink-0" style={{ borderRadius: 12, background: "#163D44", color: "#fff" }}>
                  💵 Registrar pago a cuenta
                </button>
              </div>
              {ver.length > 0 && (
                <div className="mt-3 pt-2 space-y-1" style={{ borderTop: "1px solid #EEF2EE" }}>
                  {ver.map(m => (
                    <div key={m.id} className="flex items-center gap-2 text-xs">
                      <span className="text-slate-400 shrink-0" style={{ minWidth: 62 }}>{fmtFecha(m.fecha)}</span>
                      <span className="flex-1 text-slate-600 truncate">{m.nota}{m.indice ? " · $" + fmtN(m.indice) + "/kg" : ""}</span>
                      <span className="font-black shrink-0" style={{ color: m.kg >= 0 ? "#1F7A3D" : "#C23B3B" }}>{m.kg >= 0 ? "+" : "−"}{fmtKg1(Math.abs(m.kg))} kg</span>
                      <span className="text-slate-400 shrink-0" style={{ minWidth: 84, textAlign: "right" }}>{fmtPesos(Math.abs(m.pesos || 0))}</span>
                      {m.subtipo !== "aplicado"
                        ? <button onClick={() => { if (window.confirm("¿Borrar este movimiento de la cuenta?")) setPeriodos(prev => prev.filter(p => p.id !== m.id)); }} className="text-slate-300 hover:text-red-500 font-black px-1 shrink-0" title="Borrar">✕</button>
                        : <span className="px-1 shrink-0 text-slate-300" title="Para deshacerlo, anulá ese cobro">🔒</span>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })()}
        <div className="bg-white rounded-2xl border-2 border-slate-200 p-4 space-y-4">
          <p className="text-xs font-black uppercase tracking-widest text-slate-500">Configuración de cobro</p>
          {/* Precio novillo — input libre con botones long-press */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-bold text-slate-400">Índice novillo arrendamiento ($/kg)</p>
              <button onClick={() => { guardarEstado(vacaStore.getState().__userEmail); toast("✅ Precio guardado", "success"); }}
                className="text-xs font-black px-3 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 hover:bg-emerald-100 transition-all active:scale-95">
                ☁ Guardar
              </button>
            </div>
            <PrecioNovInput value={precioNov} onChange={setPrecioNov} />
            {/* Total en vivo */}
            {kgPreview > 0 && (
              <div className="mt-2 flex items-center justify-between bg-emerald-50 border border-emerald-200 rounded-xl px-3 py-2">
                <span className="text-xs text-emerald-700 font-bold">{fmtN(Math.round(kgPreview))} kg nov</span>
                <span className="text-base font-black text-emerald-800">{fmtPesos(totalPreview)}</span>
              </div>
            )}
          </div>
          {/* Precios por categoría */}
          <div>
            <p className="text-xs font-bold text-slate-400 mb-2">Pastaje por categoría (kg nov/animal/mes)</p>
            <div className="grid grid-cols-2 gap-2">
              {CATS.map(c => {
                const col = CAT_COLORS[c.id];
                return (
                  <div key={c.id} className={`rounded-xl border p-2 ${col.bg} ${col.border} flex items-center gap-2`}>
                    <span className="text-base">{c.emoji}</span>
                    <input type="number" step="0.5" min="0" value={precios[c.id]}
                      onChange={e => setPrecios({ [c.id]: parseFloat(e.target.value) || 0 })}
                      className={`w-16 border rounded-lg px-2 py-1 text-sm font-mono font-black text-center focus:outline-none bg-white/80 ${col.border}`} />
                    <span className="text-xs text-slate-400 whitespace-nowrap">kg/mes</span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* KPIs actuales */}
        <div className="grid grid-cols-2 gap-3">
          <div className="bg-amber-50 border-2 border-amber-200 rounded-2xl p-3 text-center">
            <p className="text-xs font-black uppercase tracking-widest text-amber-700 mb-1">Por cobrar</p>
            <p className="text-2xl font-black text-amber-800">{fmtN(Math.round(kgPend))} kg</p>
            <p className="text-sm text-amber-600">{fmtPesos(pesosPend)}</p>
          </div>
          <div className="bg-emerald-50 border-2 border-emerald-200 rounded-2xl p-3 text-center">
            <p className="text-xs font-black uppercase tracking-widest text-emerald-700 mb-1">Cobrado</p>
            <p className="text-2xl font-black text-emerald-800">{fmtN(Math.round(kgPag))} kg</p>
            <p className="text-sm text-emerald-600">{fmtPesos(pesosPag)}</p>
          </div>
        </div>

        {/* Botón para abrir liquidador */}
        <button onClick={() => setShowLiquidar(p => !p)}
          className="w-full py-3.5 rounded-2xl bg-slate-800 hover:bg-slate-700 text-white font-black text-sm shadow-md transition-all active:scale-95 flex items-center justify-center gap-2">
          <span>💰</span> {showLiquidar ? "Cerrar liquidador" : "Generar nuevo cobro de período"}
        </button>

        {/* Panel liquidador */}
        {showLiquidar && (
          <div className="rounded-3xl border-2 border-slate-800 bg-slate-50 p-4 space-y-4 sim-zoom-enter">
            <p className="text-xs font-black uppercase tracking-widest text-slate-700">Liquidar período</p>

            {/* Fecha de corte — la única que importa */}
            <div className="bg-white rounded-2xl border-2 border-slate-800 p-4 space-y-3">
              <div>
                <p className="text-xs font-black text-slate-700 uppercase tracking-widest mb-1">Fecha de corte del cobro</p>
                <p className="text-xs text-slate-400 mb-2">Elegí hasta qué fecha querés liquidar. Los animales que egresaron antes de esta fecha cobran sus días exactos hasta la salida.</p>
                <input type="date" value={fechaHasta} onChange={e => setFechaHasta(e.target.value)}
                  className="w-full border-2 border-slate-800 rounded-xl px-3 py-3 text-base font-mono font-black text-center focus:outline-none" />
                <div className="flex gap-2 mt-2">
                  {[
                    { label: "Hoy", dias: 0 },
                    { label: "Ayer", dias: -1 },
                    { label: "Hace 7 días", dias: -7 },
                  ].map(({ label, dias }) => {
                    const d = new Date(); d.setDate(d.getDate() + dias);
                    const f = hoyLocalISO(d);
                    return (
                      <button key={label} onClick={() => setFechaHasta(f)}
                        className={`flex-1 text-xs font-black py-1.5 rounded-xl border-2 transition-all ${fechaHasta === f ? "bg-slate-800 text-white border-slate-800" : "bg-white text-slate-600 border-slate-200 hover:border-slate-400"}`}>
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Tropas que no entran en este corte: evita cobrar dos veces el mismo período */}
            {fueraDelCorte.length > 0 && (
              <div className="px-3 py-2 text-xs" style={{ borderRadius: 12, background: "#F4F7F3", border: "1px solid #E6EBE5", color: "#5A6B6E" }}>
                <p className="font-black mb-0.5">No entran en este corte ({fueraDelCorte.reduce((s, t) => s + (t.cabActual ?? t.cab), 0)} cab):</p>
                {fueraDelCorte.map(t => (
                  <p key={t.id}>• {t.origen || "Tropa"} ({t.cabActual ?? t.cab} cab) — {t.ultimoCobro ? "ya cobrada: devenga desde el " + fmtFecha(t.ultimoCobro) : "ingresó el " + fmtFecha(t.fechaIngreso) + ", después del corte"}</p>
                ))}
              </div>
            )}

            {/* Preview de la liquidación */}
            {preview.length > 0 ? (
              <div className="space-y-2">
                <p className="text-xs font-black uppercase tracking-widest text-slate-500">Por categoría</p>
                {previewPorCat.map((l, i) => {
                  const col = CAT_COLORS[l.cat] ?? CAT_COLORS.vacas;
                  return (
                    <div key={i} className={`rounded-xl border ${col.bg} ${col.border} p-3`}>
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <p className={`font-black text-sm ${col.text}`}>{l.origen}</p>
                          <p className="text-xs text-slate-500 mt-0.5">{l.cabActual} cab{l.cabSalidos ? <span style={{ color: "#B45309", fontWeight: 700 }}> · +{l.cabSalidos} salieron</span> : null}</p>
                        </div>
                        <div className="text-right shrink-0">
                          <p className={`font-black text-sm ${col.text}`}>{fmtN(l.kgTotal)} kg nov</p>
                          <p className="text-slate-600 font-bold text-sm">{fmtPesos(l.pesos)}</p>
                          {l.pesosSup > 0 && <p className="text-xs text-amber-600 font-bold">+ 💊 {fmtPesos(l.pesosSup)}</p>}
                        </div>
                      </div>
                      {(l.diasDetalle || []).length > 1 && (
                        <div className="mt-2 pt-2" style={{ borderTop: "1px dashed rgba(0,0,0,0.12)" }}>
                          <p className="text-[10px] font-black uppercase tracking-wider mb-1" style={{ color: "#8A9A9E" }}>⏱ Distintos días en el período</p>
                          {l.diasDetalle.map((d, k) => (
                            <div key={k}>
                              <div className="flex items-center justify-between text-[11px] gap-2" style={{ color: "#5A6B6E" }}>
                                <span className="flex-1">{d.cab} cab {d.salio ? <span style={{ color: "#B45309", fontWeight: 800 }}>(salieron)</span> : null} {d.tropas > 1 ? "(" + d.tropas + " tropas)" : ((d.nombres || [])[0] ? "· " + d.nombres[0].origen : "")} · desde {fmtFecha(d.desde)}</span>
                                <span className="font-black" style={{ color: "#1F7A3D" }}>{fmtN(d.kg)} kg</span>
                                <span className="font-black" style={{ minWidth: 58, textAlign: "right" }}>{d.dias} días</span>
                              </div>
                              {(d.nombres || []).length > 1 && d.nombres.map((nb, j) => (
                                <div key={j} className="flex items-center justify-between text-[10px] gap-2 pl-3" style={{ color: "#A9B6B9" }}>
                                  <span className="flex-1 truncate">– {nb.origen} ({nb.cab} cab)</span>
                                  <span>{fmtN(Math.round(nb.kg))} kg</span>
                                  <span style={{ minWidth: 58 }}></span>
                                </div>
                              ))}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
                {egresosPreview.length > 0 && (
                  <div className=" p-3" style={{ borderRadius: 12, background: "#FFF4EC", border: "1px solid #F5C9A4" }}>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <p className="text-xs font-black uppercase tracking-wider" style={{ color: "#B45309" }}>🚚 Animales que salieron en el período</p>
                      <p className="text-xs font-black shrink-0" style={{ color: "#B45309" }}>{egCab} cab · {fmtN(egKg)} kg</p>
                    </div>
                    {egresosPreview.map((e, i) => (
                      <div key={i} className="py-1.5" style={{ borderTop: i ? "1px dashed rgba(180,83,9,0.2)" : "none" }}>
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="flex-1 font-bold" style={{ color: "#163049" }}>{e.cab} cab · {e.origen}</span>
                          <span className="font-black" style={{ color: "#1F7A3D" }}>{fmtN(e.kg)} kg</span>
                          <span className="font-bold" style={{ color: "#5A6B6E", minWidth: 86, textAlign: "right" }}>{fmtPesos(e.pesos)}</span>
                        </div>
                        <p className="text-[11px]" style={{ color: "#8A6D52" }}>{etiquetaMotivo(e.motivo)} el {fmtFecha(e.fecha)} · estuvieron {e.dias} días (desde {fmtFecha(e.desde)}){e.obs ? " · " + e.obs : ""}</p>
                      </div>
                    ))}
                    <p className="text-[10px] mt-1.5" style={{ color: "#A07850" }}>Estos kg ya están sumados en el total de cada categoría. Se cobran los días que los animales estuvieron en el campo.</p>
                  </div>
                )}
                {saldoKgProp !== 0 && (
                  <div style={{ borderRadius: 12, padding: 12, background: saldoKgProp > 0 ? "#E9F4EC" : "#FBEAEA", border: "1px solid " + (saldoKgProp > 0 ? "#9FD4AC" : "#E7A9A9") }}>
                    <label className="flex items-center gap-2 text-sm font-bold cursor-pointer" style={{ color: saldoKgProp > 0 ? "#1F7A3D" : "#C23B3B" }}>
                      <input type="checkbox" checked={aplicarSaldo} onChange={e => setAplicarSaldo(e.target.checked)} style={{ width: 18, height: 18, accentColor: "#163D44", flexShrink: 0 }} />
                      {saldoKgProp > 0 ? "Descontar el saldo a cuenta del cliente" : "Sumar el saldo que adeuda el cliente"} ({fmtKg1(Math.abs(saldoKgProp))} kg nov)
                    </label>
                    <p className="text-xs mt-1" style={{ color: "#5A6B6E" }}>
                      {aplicarSaldo
                        ? fmtKg1(Math.abs(ajusteKg)) + " kg × $" + fmtN(precioNov) + "/kg (índice de hoy) = " + fmtPesos(Math.abs(ajustePesos)) + (saldoKgDespues > 0.01 ? " · quedan " + fmtKg1(saldoKgDespues) + " kg a cuenta" : "")
                        : "No se aplica en este cobro: el saldo queda para más adelante."}
                    </p>
                  </div>
                )}
                {/* Total */}
                <div className="bg-slate-800 text-white rounded-2xl p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="text-xs font-black uppercase tracking-widest text-white/60">Total período</p>
                      <p className="text-xs text-white/50">corte al {fmtFecha(fechaHastaEfectiva)}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-2xl font-black">{fmtPesos(totalPreview)}</p>
                    </div>
                  </div>
                  {ajustePesos !== 0 && (
                    <div className="pt-2 space-y-1" style={{ borderTop: "1px solid rgba(255,255,255,0.2)" }}>
                      <div className="flex items-start justify-between gap-2 text-sm">
                        <span className="text-white/75">{saldoKgProp > 0 ? "Saldo a favor del cliente" : "Saldo que adeuda el cliente"}</span>
                        <span className="text-right shrink-0">
                          <span className="block font-black text-white">{fmtKg1(Math.abs(saldoKgProp))} kg nov</span>
                          <span className="block text-[11px] text-white/50">≈ {fmtPesos(Math.abs(saldoKgProp) * precioNov)} al índice de hoy</span>
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <span style={{ color: ajustePesos > 0 ? "#9FE0B0" : "#F5B4B4" }}>{ajustePesos > 0 ? "− Se descuentan" : "+ Se suman"} {fmtKg1(Math.abs(ajusteKg))} kg × ${fmtN(precioNov)}</span>
                        <span className="font-black shrink-0" style={{ color: ajustePesos > 0 ? "#9FE0B0" : "#F5B4B4" }}>{ajustePesos > 0 ? "−" : "+"}{fmtPesos(Math.abs(ajustePesos))}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-black uppercase tracking-widest text-white/80">A pagar</span>
                        <span className="text-2xl font-black" style={{ color: "#5BD67C" }}>{fmtPesos(aPagarPreview)}</span>
                      </div>
                      {ajusteKg > 0 && aPagarPreview <= 0 && (
                        <p className="text-[11px] text-white/60">El saldo a favor cubre todo el período: al confirmar, el cobro queda saldado.</p>
                      )}
                      {saldoKgDespues > 0.01 && (
                        <div className="flex items-center justify-between gap-2 mt-1 px-3 py-2" style={{ borderRadius: 10, background: "rgba(91,214,124,0.16)", border: "1px solid rgba(91,214,124,0.45)" }}>
                          <span className="text-xs font-black uppercase tracking-widest" style={{ color: "#9FE0B0" }}>Queda a favor del cliente</span>
                          <span className="text-right shrink-0">
                            <span className="block text-lg font-black" style={{ color: "#5BD67C" }}>{fmtKg1(saldoKgDespues)} kg nov</span>
                            <span className="block text-[11px] text-white/60">≈ {fmtPesos(saldoKgDespues * precioNov)} al índice de hoy · para el próximo cobro</span>
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                  <div className="border-t border-white/20 pt-2 grid grid-cols-2 gap-2 text-xs">
                    <div className="p-2" style={{ borderRadius: 12, background: "rgba(255,255,255,0.12)" }}>
                      <p className="text-white/60">Pastaje ({fmtN(Math.round(kgPreview))} kg nov)</p>
                      <p className="font-black text-white">{fmtPesos(pesosPreview)}</p>
                    </div>
                    {supPreview > 0 && (
                      <div className="p-2" style={{ borderRadius: 12, background: "rgba(245,158,11,0.30)" }}>
                        <p className="text-amber-200">💊 Suplemento</p>
                        <p className="font-black text-amber-100">{fmtPesos(supPreview)}</p>
                      </div>
                    )}
                  </div>
                </div>
                <button onClick={confirmarLiquidacion}
                  className="w-full py-3.5 rounded-2xl bg-emerald-500 hover:bg-emerald-600 text-white font-black text-sm shadow-md transition-all active:scale-95">
                  Confirmar y generar cobro ✓
                </button>
              </div>
            ) : (
              <div className="text-center py-6 text-slate-400">
                <p className="text-2xl mb-1">🔍</p>
                <p className="text-sm">Sin kg a liquidar en este período</p>
              </div>
            )}
            <button onClick={() => {
              const montoStr = window.prompt("Cobro anterior de pastaje.\n\n¿Cuánto cobraste? (en pesos, solo el número):");
              if (montoStr == null) return;
              const monto = Math.round(parseMontoAR(montoStr));
              if (monto <= 0) { toast("Monto inválido", "warn"); return; }
              const fecha = window.prompt("¿Qué fecha? (AAAA-MM-DD)", hoy) || hoy;
              const nuevoCobro = {
                id: Date.now(), tipo: "cobro-periodo", anoGanadero,
                propietarioId: propCobroActivo,
                manual: true, lineas: [], kgTotal: 0,
                precioNov: precioNov ?? 0,
                pesos: monto, pesosSup: 0, totalPesos: monto,
                estado: "pagado",
                fechaCreacion: fecha, fechaDesde: fecha, fechaHasta: fecha,
                nota: "Cobro anterior (carga manual)",
              };
              setPeriodos(prev => [...prev, nuevoCobro]);
              toast("✅ Cobro anterior de $" + monto.toLocaleString("es-AR") + " registrado", "success");
            }}
              className="w-full mt-2 py-3 rounded-2xl border-2 border-dashed border-emerald-300 text-emerald-700 hover:bg-emerald-50 font-black text-sm transition-all">
              ➕ Cargar cobro anterior (monto directo)
            </button>
          </div>
        )}

        {/* Cobros pendientes */}
        {pendientes.length > 0 && (
          <div className="space-y-3">
            <p className="text-xs font-black uppercase tracking-widest text-slate-500">Por cobrar ({pendientes.length})</p>
            {pendientes.map(c => <CobRow key={c.id} c={c} />)}
          </div>
        )}

        {/* Historial pagados */}
        {pagados.length > 0 && (
          <div className="bg-white rounded-2xl border-2 border-slate-200 p-4">
            <button onClick={() => setExpandPag(p => !p)} className="flex items-center justify-between w-full">
              <div className="flex items-center gap-2">
                <span className="text-lg">📜</span>
                <span className="text-xs font-black uppercase tracking-widest text-slate-600">Historial de cobros</span>
                <span className="text-xs bg-emerald-100 text-emerald-700 font-black px-2 py-0.5 rounded-full">{pagados.length}</span>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs text-slate-400">{fmtPesos(pagados.reduce((s,p) => s + (p.totalPesos ?? p.pesos ?? 0), 0))} cobrado total</span>
                <span className="text-xs text-slate-400">{expandPag ? "▾" : "▸"}</span>
              </div>
            </button>
            {expandPag && (
              <div className="mt-3 space-y-2">
                {pagados.sort((a,b) => new Date(b.fechaCreacion) - new Date(a.fechaCreacion)).map(c => <CobRow key={c.id} c={c} />)}
                <button onClick={() => {
                  const prop = terceros.find(t => t.id == propCobroActivo);
                  exportarPDF(
                    "Historial pastaje — " + (prop?.nombre ?? "Propietario"),
                    [
                      { label: "Propietario", value: prop?.nombre ?? "-" },
                      { label: "Total cobrado", value: fmtPesos(pagados.reduce((s,p) => s + (p.totalPesos ?? p.pesos ?? 0), 0)) },
                      { label: "─────────────", value: "─────────────" },
                      ...pagados.sort((a,b) => new Date(b.fechaCreacion) - new Date(a.fechaCreacion)).map(c => ({
                        label: fmtFecha(c.fechaCreacion ?? c.fecha) + (c.modo ? " (" + c.modo + ")" : ""),
                        value: fmtPesos(c.totalPesos ?? c.pesos ?? 0)
                      })),
                    ]
                  );
                }} className="w-full py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold text-xs transition-all">
                  🖨️ Exportar historial completo PDF
                </button>
              </div>
            )}
          </div>
        )}

        {cobrados.length === 0 && !showLiquidar && (
          <div className="text-center py-8 text-slate-400">
            <p className="text-3xl mb-2">💰</p>
            <p className="text-sm">Abrí el liquidador para generar el primer cobro</p>
          </div>
        )}
      </div>
    );
  };

  // ── Vista Resumen ─────────────────────────────────────────────────────────
  const VistaResumen = () => {
    const porOrigen = (() => {
      const map = {};
      tropas.forEach(t => {
        if (!map[t.origen]) map[t.origen] = { origen: t.origen, cat: t.cat, cab: 0, kgDev: 0 };
        map[t.origen].cab    += t.cabActual ?? t.cab;
        map[t.origen].kgDev += kgDevengados(t, null);
      });
      return Object.values(map).sort((a, b) => b.kgDev - a.kgDev);
    })();

    const totalCab = tropas.reduce((s, t) => s + (t.cabActual ?? t.cab), 0);
    const totalKgDev = porOrigen.reduce((s, o) => s + o.kgDev, 0);
    const kgCobPend = periodos.filter(p => p.tipo === "egreso" && p.estado === "pendiente").reduce((s, p) => s + (p.kgTotal ?? 0), 0);
    const stockProp = stockPropio
      ? (stockPropio.cria?.vacas ?? 0) + (stockPropio.cria?.vaquillonas ?? 0) +
        (stockPropio.cria?.ternerosNoDestetados ?? 0) + (stockPropio.cria?.toros ?? 0) +
        (stockPropio.recria?.ternerosLiquidaMachos ?? 0) + (stockPropio.recria?.novillos ?? 0) +
        (stockPropio.terminacion?.novillosCampo ?? 0) + (stockPropio.terminacion?.novillosFeedlot ?? 0)
      : 0;
    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-3">
          {[
            { lbl: "Cab. pastaje",    val: totalCab,                          suf: "cab",    col: "text-slate-800" },
            { lbl: "Campo total",     val: totalCab + stockProp,               suf: "cab",    col: "text-slate-800" },
            { lbl: "Devengado hoy",   val: fmtN(Math.round(totalKgDev)),       suf: "kg nov", col: "text-emerald-700" },
            { lbl: "Por cobrar",      val: fmtN(Math.round(kgCobPend)),        suf: "kg nov", col: "text-amber-700" },
          ].map(k => (
            <div key={k.lbl} className="bg-white border rounded-2xl p-3.5 text-center kpi-pop">
              <p className="text-xs text-slate-400 uppercase tracking-widest font-bold">{k.lbl}</p>
              <p className={`text-2xl font-black ${k.col} mt-0.5`}>{k.val}</p>
              <p className="text-xs text-slate-400">{k.suf}</p>
            </div>
          ))}
        </div>
        <div className="bg-white rounded-2xl border-2 border-slate-200 p-4">
          <p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-3">Por categoría</p>
          <div className="space-y-2">
            {["vacas", "jovenes", "toros"].map(gk => {
              const tropasG = tropas.filter(t => grupoCobroDe(t) === gk);
              const cab = tropasG.reduce((s, t) => s + (t.cabActual ?? t.cab), 0);
              const kg  = tropasG.reduce((s, t) => s + kgDevengados(t, null), 0);
              if (cab === 0 && kg <= 0) return null;
              const sup = tropasG.reduce((a, t) => { const s = calcSuplemento(t, t.ultimoCobro || t.fechaIngreso, null); return { kg: a.kg + s.kgSup, pesos: a.pesos + s.pesosSup }; }, { kg: 0, pesos: 0 });
              const col = CAT_COLORS[gk] || CAT_COLORS.vacas;
              return (
                <div key={gk} className={`rounded-xl border px-3 py-2.5 ${col.bg} ${col.border}`}>
                  <div className="flex items-center gap-3">
                    <span>{GRUPO_COBRO_EMOJI[gk]}</span>
                    <span className={`flex-1 text-sm font-bold ${col.text}`}>{GRUPO_COBRO_LABEL[gk]}</span>
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-full border ${col.border} bg-white ${col.text}`}>{cab} cab</span>
                    <span className={`font-black text-sm ${col.text}`}>{fmtN(Math.round(kg))} kg</span>
                  </div>
                  {sup.kg > 0 && (
                    <div className="flex items-center gap-2 mt-1.5 pt-1.5 text-xs" style={{ borderTop: "1px solid rgba(0,0,0,0.06)" }}>
                      <span className="text-amber-600">💊 Suplemento</span>
                      <span className="flex-1 text-amber-600">{fmtN(Math.round(sup.kg))} kg consumidos</span>
                      <span className="font-black text-amber-700">{fmtPesos(sup.pesos)}</span>
                    </div>
                  )}
                  <div className="mt-1.5 pt-1.5" style={{ borderTop: "1px dashed rgba(0,0,0,0.10)" }}>
                    {tropasG.filter(t => (t.cabActual ?? t.cab) > 0 || kgDevengados(t, null) > 0)
                      .sort((a, b) => kgDevengados(b, null) - kgDevengados(a, null))
                      .map(t => {
                        const corte = t.ultimoCobro || t.fechaIngreso;
                        const d = Math.round(diasEntre(corte, null));
                        return (
                          <div key={t.id} className="flex items-center gap-2 text-[11px] py-0.5" style={{ color: "#5A6B6E" }}>
                            <span className="flex-1 truncate">• {t.origen} <span style={{ color: "#A9B6B9" }}>({t.cabActual ?? t.cab} cab{((t.tramosEgreso || []).filter(te => te.fecha >= (t.ultimoCobro || t.fechaIngreso || "")).reduce((s, te) => s + (te.cab || 0), 0)) > 0 ? " +" + ((t.tramosEgreso || []).filter(te => te.fecha >= (t.ultimoCobro || t.fechaIngreso || "")).reduce((s, te) => s + (te.cab || 0), 0)) + " salieron" : ""} · desde {fmtFecha(corte)})</span></span>
                            <span className="font-bold shrink-0" style={{ color: "#8A9A9E" }}>{d} días</span>
                            <span className={`font-black shrink-0 ${col.text}`} style={{ minWidth: 62, textAlign: "right" }}>{fmtN(Math.round(kgDevengados(t, null)))} kg</span>
                          </div>
                        );
                      })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        <div className="bg-white rounded-2xl border-2 border-slate-200 p-4">
          <p className="text-xs font-black uppercase tracking-widest text-slate-500 mb-3">Por origen / tercero</p>
          <div className="space-y-2">
            {porOrigen.map(o => {
              const col = CAT_COLORS[o.cat] ?? CAT_COLORS.vacas;
              return (
                <div key={o.origen} className="flex items-center gap-3 py-2 border-b border-slate-100 last:border-0">
                  <div style={{ width: 8, height: 8, borderRadius: "50%", background: col.dot, flexShrink: 0 }} />
                  <span className="flex-1 text-sm text-slate-700 font-semibold">{o.origen}</span>
                  <span className="text-xs text-slate-400 font-semibold">{o.cab} cab</span>
                  <span className="font-black text-sm text-emerald-700">{fmtN(Math.round(o.kgDev))} kg</span>
                  <span className="text-xs text-slate-400">{fmtK1(o.kgDev * precioNov)}</span>
                </div>
              );
            })}
          </div>
          <div className="mt-3 pt-2 border-t-2 border-slate-200 flex justify-between">
            <span className="font-black text-slate-700">Total devengado hoy</span>
            <div className="text-right">
              <span className="font-black text-emerald-700">{fmtN(Math.round(totalKgDev))} kg nov</span>
              <span className="text-slate-400 text-xs ml-2">{fmtK1(totalKgDev * precioNov)}</span>
            </div>
          </div>
        </div>
        {/* Gestión de terceros */}
        <div className="bg-white rounded-2xl border-2 border-slate-200 p-4">
          <div className="flex items-center justify-between mb-3">
            <p className="text-xs font-black uppercase tracking-widest text-slate-500">Propietarios</p>
            <button onClick={() => setModal("tercero")}
              className="text-xs font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-3 py-1.5 rounded-xl hover:bg-emerald-100 transition-all">
              + Agregar
            </button>
          </div>
          {terceros.length === 0 && <p className="text-xs text-slate-400 italic">Sin propietarios cargados</p>}
          <div className="space-y-1.5">
            {terceros.map(t => {
              const tropasDelTercero = tropas.filter(tr => dueñoDe(tr) === t.id);
              const cabTotal = tropasDelTercero.reduce((s, tr) => s + (tr.cabActual ?? tr.cab), 0);
              return (
                <div key={t.id} className="border-b border-slate-100 last:border-0">
                  <div className="flex items-center gap-2 py-1.5">
                    <div className="w-7 h-7 rounded-full bg-slate-800 text-white font-black text-xs flex items-center justify-center">{t.nombre.slice(0, 2).toUpperCase()}</div>
                    <div className="flex-1">
                      <span className="text-sm font-semibold text-slate-700">{t.nombre}</span>
                      {cabTotal > 0 && <span className="text-xs text-slate-400 ml-2">{cabTotal} cab</span>}
                      {tropasDelTercero.length > 0 && <span className="text-xs text-amber-600 ml-2">{tropasDelTercero.length} tropas</span>}
                    </div>
                    <button onClick={() => setConfirmDeleteProp(t.id)}
                      className="text-xs text-slate-300 hover:text-red-500 font-black transition-colors px-1">✕</button>
                  </div>
                  {confirmDeleteProp === t.id && (
                    <div className="mb-2 mx-1 bg-red-50 border-2 border-red-200 rounded-2xl p-3 space-y-2">
                      <p className="text-xs font-black text-red-700">⚠️ ¿Eliminar a {t.nombre}?</p>
                      <p className="text-xs text-red-600">
                        Esto eliminará el propietario y sus <b>{tropasDelTercero.length} tropas</b> con toda su información de pastaje y cobros. <b>Esta acción no se puede deshacer.</b>
                      </p>
                      <div className="flex gap-2">
                        <button onClick={() => {
                          setTerceros(prev => prev.filter(x => x.id !== t.id));
                          setTropas(prev => prev.filter(x => x.terceroId !== t.id));
                          setConfirmDeleteProp(null);
                          if (propSelec === t.id) setPropSelec(null);
                        }} className="flex-1 py-2 rounded-xl bg-red-500 hover:bg-red-600 text-white text-xs font-black transition-all active:scale-95">
                          Sí, eliminar todo
                        </button>
                        <button onClick={() => setConfirmDeleteProp(null)}
                          className="flex-1 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-black transition-all active:scale-95">
                          Cancelar
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Exportar resumen */}
        <button onClick={() => {
          const fecha = new Date().toLocaleDateString("es-AR", { dateStyle: "long" });
          exportarPDF(
            "Resumen Pastaje — " + fecha,
            [
              { label: "Fecha",           value: fecha },
              { label: "Cab. en pastaje", value: totalCab + " cab" },
              { label: "Devengado hoy",   value: fmtN(Math.round(totalKgDev)) + " kg nov · $" + fmtK1(totalKgDev * precioNov) },
              { label: "Por cobrar",      value: fmtN(Math.round(kgCobPend)) + " kg nov" },
              { label: "─ Por categoría ─", value: "─" },
              ...["vacas", "jovenes", "toros"].map(gk => {
                const tropasG = tropas.filter(t => grupoCobroDe(t) === gk);
                const cab = tropasG.reduce((s, t) => s + (t.cabActual ?? t.cab), 0);
                const kg  = tropasG.reduce((s, t) => s + kgDevengados(t, null), 0);
                if (!cab && kg <= 0) return null;
                const sup = tropasG.reduce((a, t) => { const s = calcSuplemento(t, t.ultimoCobro || t.fechaIngreso, null); return { kg: a.kg + s.kgSup, pesos: a.pesos + s.pesosSup }; }, { kg: 0, pesos: 0 });
                const base = { label: GRUPO_COBRO_EMOJI[gk] + " " + GRUPO_COBRO_LABEL[gk], value: cab + " cab · " + fmtN(Math.round(kg)) + " kg nov · $" + fmtK1(kg * precioNov) };
                // Detalle de cada tropa del grupo: nombre, desde cuándo devenga, días y kg
                const detalle = tropasG
                  .filter(t => (t.cabActual ?? t.cab) > 0 || kgDevengados(t, null) > 0)
                  .sort((a, b) => kgDevengados(b, null) - kgDevengados(a, null))
                  .map(t => {
                    const corte = t.ultimoCobro || t.fechaIngreso;
                    const d = Math.round(diasEntre(corte, null));
                    const k = kgDevengados(t, null);
                    return { label: "   • " + String(t.origen || "Tropa") + " (" + (t.cabActual ?? t.cab) + " cab" + (((t.tramosEgreso || []).filter(te => te.fecha >= (t.ultimoCobro || t.fechaIngreso || "")).reduce((s, te) => s + (te.cab || 0), 0)) > 0 ? " +" + ((t.tramosEgreso || []).filter(te => te.fecha >= (t.ultimoCobro || t.fechaIngreso || "")).reduce((s, te) => s + (te.cab || 0), 0)) + " salieron" : "") + ")", value: fmtN(Math.round(k)) + " kg · " + d + " días · desde " + fmtFecha(corte) };
                  });
                const supLine = sup.kg > 0 ? [{ label: "   💊 Suplemento", value: fmtN(Math.round(sup.kg)) + " kg · $" + fmtK1(sup.pesos) }] : [];
                return [base, ...detalle, ...supLine];
              }).filter(Boolean).flat(),
              { label: "─────────────", value: "─" },
              (() => {
                const supTot = tropas.reduce((a, t) => { const s = calcSuplemento(t, t.ultimoCobro || t.fechaIngreso, null); return { kg: a.kg + s.kgSup, pesos: a.pesos + s.pesosSup }; }, { kg: 0, pesos: 0 });
                return supTot.kg > 0 ? { label: "💊 Suplemento total", value: fmtN(Math.round(supTot.kg)) + " kg · $" + fmtK1(supTot.pesos) } : null;
              })(),
              { label: "TOTAL", value: totalCab + " cab · " + fmtN(Math.round(totalKgDev)) + " kg nov · $" + fmtK1(totalKgDev * precioNov) },
            ].filter(Boolean)
          );
        }} className="w-full py-3 rounded-2xl bg-slate-800 hover:bg-slate-900 text-white font-black text-sm transition-all active:scale-95 flex items-center justify-center gap-2">
          🖨️ Exportar resumen del campo PDF
        </button>
      </div>
    );
  };

  // ── Render principal ──────────────────────────────────────────────────────
  return (
    <div className="space-y-4 section-enter">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="font-black text-slate-800 text-xl tracking-tight">🤝 Pastaje</h2>
          <p className="text-xs text-slate-400 mt-0.5">
            {totalCabPastaje} cab · <span className="text-slate-400">devengado sin facturar:</span> <span className="font-bold text-emerald-700">{fmtN(Math.round(kgTotalesHoy))} kg nov</span>
            {kgPendientes > 0 && <> · <span className="text-amber-600 font-bold">{fmtN(Math.round(kgPendientes))} kg facturados sin cobrar</span></>}
          </p>
        </div>
        <button onClick={syncToParent}
          className="text-xs font-black px-3 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-xl transition-all active:scale-95 shadow-sm">
          💾 Guardar
        </button>
      </div>
      <div className="flex gap-2 flex-wrap">
        {TABS.map(({ id, label, emoji }) => (
          <button key={id} onClick={() => setVista(id)}
            className={`flex items-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl font-black text-xs tracking-wide transition-all whitespace-nowrap
              ${vista === id ? "bg-emerald-600 text-white shadow-md" : "bg-white border border-slate-200 text-slate-500 hover:border-emerald-300 hover:text-emerald-700"}`}>
            <span>{emoji}</span><span>{label}</span>
          </button>
        ))}
      </div>
      <div key={vista}>
        {/* Banner de corrección de fechas */}
        {necesitaCorreccion && (
          <div className="mx-4 mb-3 bg-amber-50 border-2 border-amber-300 rounded-2xl p-3 flex items-center gap-3">
            <span className="text-lg">⚠️</span>
            <div className="flex-1">
              <p className="text-xs font-black text-amber-800">Fechas de ingreso incorrectas detectadas</p>
              <p className="text-xs text-amber-600">Las tropas tienen fecha de hoy en lugar del 21/04/2026.</p>
            </div>
            <button onClick={corregirFechas}
              className="text-xs font-black px-3 py-2 bg-amber-500 text-white rounded-xl hover:bg-amber-600 transition-all active:scale-95 shrink-0">
              🔧 Corregir
            </button>
          </div>
        )}
        {vista === "tropas"  && VistaTropas()}
        {vista === "eventos" && <VistaEventos />}
        {vista === "cobros"  && <VistaCobros />}
        {vista === "resumen" && <VistaResumen />}
      </div>
      {modal === "tropa"   && <ModalNuevaTropa   onClose={() => setModal(null)} />}
      {modal === "evento"  && <ModalEvento        onClose={() => setModal(null)} />}
      {modal === "egresos" && <ModalEgresosMulti  onClose={() => setModal(null)} />}
      {modal === "pago" && pagoCtx && <ModalPagoCuenta ctx={pagoCtx} onClose={() => { setModal(null); setPagoCtx(null); }} />}
      {modal === "tercero" && <ModalTercero        onClose={() => setModal(null)} />}
      {tropaEgreso         && <ModalEgreso tropa={tropaEgreso} onClose={() => setTropaEgreso(null)} />}
      {tropaSuplemento     && <ModalSuplemento tropa={tropaSuplemento} onClose={() => setTropaSuplemento(null)} />}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// ESTRATEGIA COMERCIAL
// ═══════════════════════════════════════════════════════════════════════════
function EstrategiaComercial({ userEmail, onLogout }) {
  const [vistaActual, setVistaActual]   = useState("inicio");
  const [activeTab,   setActiveTab]     = useState("vientres");
  const [syncData,    setSyncData]      = useState(null);
  const [descarteData, setDescarteData] = useState(null);
  // Simulaciones desde el store (persisten en Firestore vía autosave)
  const simulaciones = useStore(vacaStore, s => s.simulaciones);
  const setSimulaciones = (updater) => {
    const actual = vacaStore.getState().simulaciones;
    const nuevo = typeof updater === "function" ? updater(actual) : updater;
    vacaStore.setState({ simulaciones: nuevo });
  };
  const [guardando,    setGuardando]    = useState(false);
  const [ultimoGuardado, setUltimoGuardado] = useState(null);
  const { toasts, push: pushToast } = useToast();

  // ── Optimización mobile robusta ──────────────────────────────────────────
  // 1) Garantiza el <meta viewport>.
  // 2) Detecta si es un dispositivo TÁCTIL (celular/tablet) por hardware y le
  //    pone la clase .is-mobile al <html>. El tamaño grande se aplica con esa
  //    clase (ver GLOBAL_STYLE), así NO depende del ancho de pantalla ni se
  //    rompe con el modo "Sitio para computadoras" del navegador.
  useEffect(() => {
    let meta = document.querySelector('meta[name="viewport"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "viewport");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", "width=device-width, initial-scale=1, viewport-fit=cover");

    const esTactil =
      (navigator.maxTouchPoints || 0) > 0 ||
      "ontouchstart" in window ||
      (window.matchMedia && window.matchMedia("(pointer: coarse)").matches) ||
      /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
    document.documentElement.classList.toggle("is-mobile", esTactil);
  }, []);

  // ── Cargar estado de Firestore al iniciar — ahora se hace en App ─────────

  // ── Auto-guardar cuando el store cambia (debounce 2s) ────────────────────
  useEffect(() => {
    if (!userEmail) return;
    vacaStore.setState({ __userEmail: userEmail });
    let timer;
    const unsub = vacaStore.subscribe(() => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          await guardarEstado(userEmail);
          const ahora = new Date();
          setUltimoGuardado(`${ahora.getHours()}:${String(ahora.getMinutes()).padStart(2,"0")}`);
        } catch(e) {
          console.warn("Auto-save falló:", e.message);
        }
      }, 2000);
    });
    return () => { unsub(); clearTimeout(timer); };
  }, [userEmail]);

  // ── Guardar estado en Firestore ───────────────────────────────────────────
  const handleGuardar = async () => {
    setGuardando(true);
    try {
      console.log("🔵 Guardando para:", userEmail, "| auth:", auth.currentUser?.email);
      await guardarEstado(userEmail);
      const ahora = new Date();
      setUltimoGuardado(`${ahora.getHours()}:${String(ahora.getMinutes()).padStart(2,"0")}`);
      pushToast("✅ Datos guardados en la nube", "success");
      console.log("✅ Guardado OK");
    } catch (err) {
      console.error("❌ Error guardando:", err.code, err.message);
      pushToast(`❌ Error: ${err.code || err.message}`, "warn");
    } finally {
      setGuardando(false);
    }
  };

  // ── Año ganadero ──────────────────────────────────────────────────────────
  const anoGanaderoActual = useStore(vacaStore, s => s.anoGanaderoActual);
  const historialAnos     = useStore(vacaStore, s => s.historialAnos);

  // ── Stock compartido con Mi Campo — LEE DEL STORE GLOBAL ─────────────────
  const campoCria           = useStore(vacaStore, s => s.campoCria);
  const campoRecria         = useStore(vacaStore, s => s.campoRecria);
  const campoTerminacion    = useStore(vacaStore, s => s.campoTerminacion);
  const campoPastaje        = useStore(vacaStore, s => s.campoPastaje);
  const movimientos         = useStore(vacaStore, s => s.movimientos) ?? [];
  const setCampoCria        = (p) => vacaStore.getState().setCampoCria(p);
  const setCampoRecria      = (p) => vacaStore.getState().setCampoRecria(p);
  const setCampoTerminacion = (p) => vacaStore.getState().setCampoTerminacion(p);
  const setCampoPastaje     = (p) => vacaStore.getState().setCampoPastaje(p);
  const setMovimientos      = (fn) => vacaStore.getState().setMovimientos(fn);

  // ── Agregar al campo desde simulador — usa el store ─────────────────────
  const handleAgregarAlCampo = (datos) => {
    vacaStore.getState().agregarAlCampo(datos);
    const labels = {
      "terneros-compra-machos":  "terneros machos compra → Recría",
      "terneros-compra-hembras": "terneras compra → Recría",
      "vacas":                   "vacas → Cría",
      "vaquillonas":             "vaquillonas → Cría",
      "novillos-campo":          "novillos → Terminación campo",
      "novillos-feedlot":        "novillos → Terminación feedlot",
    };
    pushToast(`✅ ${datos.cantidad} ${labels[datos.categoria] || datos.categoria}`, "success");
  };

  // ── Cerrar año ganadero ───────────────────────────────────────────────────
  const handleCerrarAno = (datosVivo) => {
    // PILAR 2: usa la action del store que hace el envejecimiento biológico real
    const snap = vacaStore.getState().cerrarAnoGanadero(datosVivo);
    if (snap) { try { descargarRespaldo(); } catch (e) { console.warn("auto-respaldo:", e); } }
    const r = snap.resumen;
    pushToast(
      `✅ Año ${snap.ano} cerrado → ${r.totalDest} terneros · ${r.vacasDescarte} vacas descarte · ${r.hembrasRepos} vaquillonas reposición`,
      "success"
    );
  };

  const handleReabrirAno = () => {
    const ano = vacaStore.getState().reabrirUltimoAno();
    if (ano) pushToast(`↩ Año ${ano} reabierto — ya podés editarlo y volver a cerrarlo.`, "success");
    else pushToast("No hay años cerrados para reabrir.", "info");
    return ano;
  };

  const CATEGORIAS = {
    poder:         { label: "Poder de Compra",     emoji: "⇄" },
    vientres:      { label: "Proyecto Vientres",   emoji: "🐄" },
    invernada:     { label: "Comparador Invernada", emoji: "⚖️" },
    "recria-compra": { label: "Compra de Recría",  emoji: "🐂" },
  };

  const agregarSimulacion = (sim) => {
    const cat = CATEGORIAS[sim.tab] || { label: sim.tab, emoji: "📋" };
    setSimulaciones((prev) => [{
      ...sim,
      id: Date.now(),
      fecha: new Date().toLocaleString("es-AR", { dateStyle: "short", timeStyle: "short" }),
      categoriaLabel: cat.label,
      categoriaEmoji: cat.emoji,
    }, ...prev]);
  };
  const borrarSimulacion = (id) => { setSimulaciones((prev) => prev.filter((s) => s.id !== id)); pushToast("Simulación eliminada", "warn"); };
  const borrarTodas = () => { setSimulaciones([]); pushToast("Historial borrado", "warn"); };

  // Cotizaciones — del store global, sincronizadas con todos los simuladores
  const global    = useStore(vacaStore, s => s.global);
  const setGlobal = (p) => vacaStore.getState().setGlobal(p);

  const gastos    = useStore(vacaStore, s => s.gastos);
  const setGastos = (p) => vacaStore.getState().setGastos(p);

  // Navigate from dashboard
  const handleNavigate = (tabId) => {
    if (tabId === "campo") {
      setVistaActual("campo");
    } else if (tabId === "recria-compra") {
      setActiveTab("recria-compra");
      setVistaActual("simuladores");
    } else if (tabId === "simulador-menu") {
      setVistaActual("simulador-menu");
    } else {
      setActiveTab(tabId);
      setVistaActual("simuladores");
    }
  };

  // Sync from Mi Campo to specific simulator
  const handleSincronizar = (datos) => {
    // Special action: pasar terneros destetados a recría
    if (datos._accion === "pasar-destete-recria") {
      // Machos → recría para venta
      // Hembras venta → recría para venta (ternerosLiquidaHembras)
      // Hembras reposición → cría como futuras vaquillonas
      setCampoRecria(p => ({
        ...p,
        ternerosLiquidaMachos: p.ternerosLiquidaMachos + datos.machos,
        ternerosLiquidaHembras: p.ternerosLiquidaHembras + (datos.hembrasVenta || 0),
      }));
      if (datos.hembrasReposicion > 0) {
        setCampoCria(p => ({ ...p, vaquillonas: p.vaquillonas + datos.hembrasReposicion }));
      }
      setCampoCria(p => ({ ...p, ternerosNoDestetados: 0 }));
      const total = datos.machos + (datos.hembrasVenta||0) + (datos.hembrasReposicion||0);
      pushToast(`✅ ${total} terneros destetados — ${datos.machos}M · ${datos.hembrasVenta||0}H venta · ${datos.hembrasReposicion||0}H reposición`, "success");
      return;
    }
    if (datos._accion === "deshacer-destete") {
      setCampoRecria(p => ({
        ...p,
        ternerosLiquidaMachos: Math.max(0, p.ternerosLiquidaMachos - datos.machos),
        ternerosLiquidaHembras: Math.max(0, p.ternerosLiquidaHembras - datos.hembras),
      }));
      pushToast(`↩ Destete deshecho — terneros removidos de Recría`, "warn");
      return;
    }
    setSyncData(datos);
    // Route directly to the target simulator
    if (datos.target === "poder") {
      setActiveTab("poder");
      setVistaActual("simuladores");
      pushToast("Cargando Poder de Compra con tus novillos ✓", "success");
    } else if (datos.target === "vientres") {
      setActiveTab("vientres");
      setVistaActual("simuladores");
      pushToast("Cargando Proyecto Vientres con tu rodeo ✓", "success");
    } else if (datos.target === "invernada") {
      setActiveTab("invernada");
      setVistaActual("simuladores");
      pushToast("Cargando Comparador con tus novillos ✓", "success");
    } else {
      setVistaActual("simulador-menu");
      pushToast("Datos sincronizados al simulador ✓", "success");
    }
  };

  const handleDescarte = (data) => {
    setDescarteData(data);
    setActiveTab("invernada");
  };

  // ── Render dashboard ─────────────────────────────────────────────────────
  if (vistaActual === "inicio") {
    return (
      <>
        <style dangerouslySetInnerHTML={{ __html: GLOBAL_STYLE }} />
        <ToastContainer toasts={toasts} />
        <Dashboard
          userEmail={userEmail}
          global={global}
          gastos={gastos}
          simulaciones={simulaciones}
          onNavigate={handleNavigate}
          onLogout={onLogout}
        />
      </>
    );
  }

  // ── Render Mi Campo ───────────────────────────────────────────────────────
  if (vistaActual === "campo") {
    return (
      <>
        <style dangerouslySetInnerHTML={{ __html: GLOBAL_STYLE }} />
        <ToastContainer toasts={toasts} />
        <MiCampo
          onVolver={() => setVistaActual("inicio")}
          onSincronizar={handleSincronizar}
          cria={campoCria} setCria={setCampoCria}
          recria={campoRecria} setRecria={setCampoRecria}
          terminacion={campoTerminacion} setTerminacion={setCampoTerminacion}
          anoGanadero={anoGanaderoActual}
          historialAnos={historialAnos}
          onCerrarAno={handleCerrarAno}
          onReabrirAno={handleReabrirAno}
          campoPastaje={campoPastaje}
          setCampoPastaje={setCampoPastaje}
          precioNovilloGlobal={global.precioNovilloInmag}
          movimientos={movimientos}
          setMovimientos={setMovimientos}
          onToast={pushToast}
        />
      </>
    );
  }

  // ── Render Simulador Menu ─────────────────────────────────────────────────
  if (vistaActual === "simulador-menu") {
    return (
      <>
        <style dangerouslySetInnerHTML={{ __html: GLOBAL_STYLE }} />
        <ToastContainer toasts={toasts} />
        <SimuladorMenu
          onVolver={() => setVistaActual("inicio")}
          onNavigate={(tabId) => { setActiveTab(tabId); setVistaActual("simuladores"); }}
          simulaciones={simulaciones}
          syncData={syncData}
        />
      </>
    );
  }

  // ── Render simulators ────────────────────────────────────────────────────
  const tabInfo = {
    poder:     { label: "Poder de Compra",   icon: "⇄",  color: "from-sky-500 to-cyan-500",     badge: "bg-sky-500" },
    vientres:  { label: "Proyecto Vientres", icon: "🐄", color: "from-violet-500 to-purple-600", badge: "bg-violet-500" },
    invernada: { label: "Comp. Invernada",   icon: "⚖️", color: "from-emerald-500 to-teal-500",  badge: "bg-emerald-600" },
    chacra:    { label: "Chacra Alimento",  icon: "🌽", color: "from-lime-500 to-green-600",   badge: "bg-lime-600" },
  };
  const current = tabInfo[activeTab] || tabInfo.poder;

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: GLOBAL_STYLE }} />
      <ToastContainer toasts={toasts} />

      <div className="app-bg text-slate-800 font-sans antialiased min-h-screen">

        {/* ── Sticky top nav ───────────────────────────────────────────── */}
        <nav className="sticky top-0 z-50 bg-white border-b-2 border-slate-100 shadow-md simulator-enter">
          {/* Colored accent strip */}
          <div className={`h-1 w-full bg-gradient-to-r ${current.color}`} />

          <div className="max-w-[1100px] mx-auto px-3 sm:px-6 lg:px-8 py-2.5 flex items-center justify-between gap-3">

            {/* Back button → vuelve al menú de simuladores */}
            <div className="flex items-center gap-2">
              <button
                onClick={() => setVistaActual("simulador-menu")}
                className="flex items-center gap-2.5 bg-gradient-to-r from-slate-800 to-slate-700 hover:from-slate-700 hover:to-slate-600 text-white font-black text-xs sm:text-sm px-4 py-2.5 rounded-2xl shadow-md hover:shadow-lg transition-all active:scale-95 group"
                style={{transition:"all 0.2s cubic-bezier(0.34,1.56,0.64,1)"}}
              >
                <ArrowLeft size={18} className="transition-transform group-hover:-translate-x-1" />
                <span>Simuladores</span>
              </button>
              <button
                onClick={() => setVistaActual("campo")}
                className="flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs px-3 py-2.5 rounded-2xl shadow-md transition-all active:scale-95"
                title="Ir a Mi Campo"
              >
                <span>🐄</span>
                <span className="hidden sm:inline">Mi Campo</span>
              </button>
            </div>

            {/* Logo + module badge — center */}
            <div className="flex items-center gap-2.5 flex-1 justify-center min-w-0">
              <img
                src={`data:image/png;base64,${LOGO_B64}`}
                alt="SoyPekun"
                className="h-11 sm:h-14 object-contain shrink-0"
                style={{ maxWidth: "160px" }}
              />
              <div className={`${current.badge} text-white font-black text-xs px-3 py-1.5 rounded-full flex items-center gap-1.5 shadow-sm shrink-0`}>
                <span>{current.icon}</span>
                <span className="hidden sm:inline">{current.label}</span>
              </div>
            </div>

            {/* Guardar + simulaciones badge — right */}
            <div className="shrink-0 flex items-center gap-2">
              {simulaciones.length > 0 && (
                <span className="text-xs font-bold bg-emerald-100 text-emerald-700 border-2 border-emerald-200 px-3 py-1.5 rounded-full badge-pulse hidden sm:inline-flex items-center gap-1">
                  {simulaciones.length} 💾
                </span>
              )}
              <button
                onClick={handleGuardar}
                disabled={guardando}
                title={ultimoGuardado ? `Último guardado: ${ultimoGuardado}` : "Guardar en la nube"}
                className={`flex items-center gap-1.5 text-xs font-black px-3 py-2 rounded-xl border-2 transition-all active:scale-95
                  ${guardando
                    ? "bg-slate-100 border-slate-200 text-slate-400 cursor-wait"
                    : "bg-emerald-50 border-emerald-300 text-emerald-700 hover:bg-emerald-100 hover:border-emerald-400 shadow-sm"
                  }`}
              >
                {guardando ? (
                  <><span className="animate-spin">⟳</span><span className="hidden sm:inline">Guardando…</span></>
                ) : (
                  <><span>☁</span><span className="hidden sm:inline">{ultimoGuardado ? ultimoGuardado : "Guardar"}</span></>
                )}
              </button>
            </div>
          </div>
        </nav>

        <div className="w-full max-w-[1100px] mx-auto px-2 sm:px-6 lg:px-8 py-4 md:py-6">

          {/* Global panel */}
          <GlobalPanel />

          {/* Simulator content — no tabs */}
          {syncData && (
            <div className="mb-4 rounded-2xl border-2 border-emerald-200 bg-gradient-to-r from-emerald-50 to-teal-50 px-4 py-3 flex items-center gap-3 simulator-enter">
              <div className="w-7 h-7 rounded-xl bg-emerald-500 flex items-center justify-center text-white shrink-0">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>
              </div>
              <div className="flex-1">
                <p className="text-xs font-black uppercase tracking-widest text-emerald-700">Datos cargados desde Mi Campo</p>
                <p className="text-xs text-emerald-600 mt-0.5">{syncData.descripcion}</p>
              </div>
              <button onClick={() => setSyncData(null)} className="text-xs text-emerald-500 hover:text-red-500 font-bold transition-colors">✕ Limpiar</button>
            </div>
          )}
          <div key={activeTab + (syncData ? "-sync" : "")} className="bg-white rounded-3xl p-3 sm:p-5 md:p-8 sim-zoom-enter" style={{border:"1px solid #E6EBE5",boxShadow:"0 1px 2px rgba(22,48,73,.04)"}}>
            {activeTab === "poder"
              ? <PoderDeCompra onGuardar={agregarSimulacion} onToast={pushToast}
                  initialVenta={syncData?.target === "poder" ? syncData.venta : undefined}
                  onAgregarAlCampo={handleAgregarAlCampo} />
              : activeTab === "vientres"
              ? <ProyectoVientres onDescarte={handleDescarte} onGuardar={agregarSimulacion} onToast={pushToast}
                  initialInputs={syncData?.target === "vientres" ? syncData.inputs : undefined}
                  onAgregarAlCampo={handleAgregarAlCampo} />
              : activeTab === "recria-compra"
              ? <CompraRecria onGuardar={agregarSimulacion} onToast={pushToast}
                  onAgregarAlCampo={handleAgregarAlCampo} />
              : activeTab === "chacra"
              ? <ChacraAlimento onGuardar={agregarSimulacion} onToast={pushToast}
                  onAgregarAlCampo={handleAgregarAlCampo} />
              : <ComparadorInvernada descarteData={descarteData} onGuardar={agregarSimulacion} onToast={pushToast}
                  initialBase={syncData?.target === "invernada" ? syncData.base : undefined}
                  onAgregarAlCampo={handleAgregarAlCampo} />
            }
          </div>

          {/* Historial de simulaciones */}
          <SimulacionesPanel simulaciones={simulaciones} onBorrar={borrarSimulacion} onBorrarTodas={borrarTodas} />

          <p className="text-center text-xs text-slate-400 mt-8 pb-4">
            Los cálculos son estimativos · Consultá con tu asesor antes de tomar decisiones de inversión.
          </p>
        </div>
      </div>
    </>
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// APP — Wrapper con autenticación Firebase
// ═══════════════════════════════════════════════════════════════════════════
export default function App() {
  const [user,         setUser]         = useState(null);
  const [loading,      setLoading]      = useState(true);
  const [datosListos,  setDatosListos]  = useState(false);
  const [isOnline,     setIsOnline]     = useState(typeof navigator !== "undefined" ? navigator.onLine : true);
  const [syncPending,  setSyncPending]  = useState(() => loadQueue().length > 0);
  const [syncing,      setSyncing]      = useState(false);

  // ── Detectar cambios de conexión ─────────────────────────────────────────
  useEffect(() => {
    const goOnline = async () => {
      setIsOnline(true);
      if (loadQueue().length > 0) {
        setSyncing(true);
        await flushQueue();
        setSyncPending(loadQueue().length > 0);
        setSyncing(false);
      }
    };
    const goOffline = () => setIsOnline(false);
    window.addEventListener("online",  goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online",  goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  // ── Escuchar cambios de auth ──────────────────────────────────────────────
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (u) => {
      setUser(u);
      if (u) {
        // Cargar datos de Firestore antes de mostrar la app
        try {
          await cargarEstado(u.email);
        } catch(e) {
          console.warn("No se pudo cargar de Firestore:", e.message);
        }
        setDatosListos(true);
      }
      setLoading(false);
    });
    return unsub;
  }, []);

  const handleLogout = () => signOut(auth);

  // ── Loading ───────────────────────────────────────────────────────────────
  if (loading || (user && !datosListos)) {
    return (
      <>
        <style dangerouslySetInnerHTML={{ __html: `
          @keyframes appSpin { to { transform: rotate(360deg); } }
          .app-spinner { animation: appSpin 0.8s linear infinite; }
        ` }} />
        <div style={{
          minHeight:"100vh", background:"#163d44",
          display:"flex", alignItems:"center", justifyContent:"center",
          flexDirection:"column", gap:"16px",
        }}>
          <img src={`data:image/png;base64,${LOGO_LOGIN_B64}`} alt="SoyPekun"
            style={{ height:"120px", objectFit:"contain" }} />
          <div className="app-spinner" style={{
            width:"32px", height:"32px",
            border:"3px solid rgba(255,255,255,0.3)",
            borderTopColor:"#fff", borderRadius:"50%",
          }} />
          <p style={{color:"rgba(255,255,255,0.6)", fontSize:"13px"}}>Cargando datos...</p>
        </div>
      </>
    );
  }

  // ── No autenticado → Login ────────────────────────────────────────────────
  if (!user) {
    return <LoginScreen />;
  }

  // ── Autenticado → App principal ───────────────────────────────────────────
  return (
    <>
      {/* ── Banner de estado de conexión ───────────────────────── */}
      {(!isOnline || syncPending || syncing) && (
        <div style={{
          position: "fixed", top: 0, left: 0, right: 0, zIndex: 9999,
          padding: "10px 16px",
          background: syncing ? "#1e40af" : syncPending ? "#d97706" : "#374151",
          color: "#fff", fontSize: "13px", fontWeight: "700",
          display: "flex", alignItems: "center", justifyContent: "center", gap: "8px",
          boxShadow: "0 2px 8px rgba(0,0,0,0.3)",
          textAlign: "center",
        }}>
          {syncing ? (
            <><span style={{animation:"spin 1s linear infinite",display:"inline-block"}}>🔄</span> Sincronizando datos con el servidor...</>
          ) : syncPending ? (
            <><span>📤</span> Tenés cambios pendientes — se subirán cuando haya internet</>
          ) : (
            <><span>📴</span> Sin conexión — trabajás en modo offline. Los cambios se guardan localmente.</>
          )}
        </div>
      )}
      <div style={{ paddingTop: (!isOnline || syncPending || syncing) ? "36px" : "0" }}>
        <EstrategiaComercial
          userEmail={user.email}
          onLogout={handleLogout}
          isOnline={isOnline}
          syncPending={syncPending}
        />
      </div>
    </>
  );
}
