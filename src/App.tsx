import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Canvas, useFrame, useThree, useStore } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import { TOUCH } from 'three'
import { Sky } from './scene/Sky'
import { TerrainLod } from './scene/TerrainLod'
import { Roads } from './scene/Roads'
import { Buildings } from './scene/Buildings'
import { Piezas } from './scene/Piezas'
import { CapaPuntos } from './scene/CapaPuntos'
import { LimitesMunicipales } from './scene/LimitesMunicipales'
import { SombrasEdificios } from './scene/SombrasEdificios'
import { fechaDeEscena } from './scene/sol'
import { telemetria } from './scene/telemetria'
import { FlyTo, Vista, bboxCenterAndSpan, idsCenterAndSpan, enuOf, type Encuadre, type ApiVista } from './scene/Camera'
import { usePicking } from './scene/PickingPass'
import { LassoOverlay, pointInLasso, type Pt } from './ui/LassoOverlay'
import { SearchPanel } from './ui/SearchPanel'
import { Ficha } from './ui/Ficha'
import { FichaRasgo } from './ui/FichaRasgo'
import { MapControls, BarraArchivo, BarraEscala, Atribucion } from './ui/MapControls'
import { MiniMapa } from './ui/MiniMapa'
import { capasDesdeUrl, capasAUrl } from './ui/capasUrl'
import { Foto, PanelFoto, type ApiFoto, type EstadoFoto } from './foto/Foto'
import { indexar, buscar, type Resultado } from './ui/search'
import { usarTema } from './ui/usarTema'
import { usarMovil, borde } from './ui/movil'
import { T, nf } from './ui/theme'
import type { Escala } from './ui/escala'
import type { Mirilla } from './ui/disco'
import { loadRelieve, loadVias, loadLimites } from './data/load'
import { CAPAS_FIJAS, CAPAS, type Capa, type Rasgo } from './data/capas'
import { BBOX } from './data/constants'
import { AttrStore } from './data/store'
import { AttrTexture } from './data/attrTexture'
import { isFsAccessSupported, pickFile, checkHandle, reconnectHandle, readJSON, downloadJSON, useAutosave } from './data/persist'
import type { Registro, Way } from './data/types'

type Relieve = Awaited<ReturnType<typeof loadRelieve>>
type Vias = Awaited<ReturnType<typeof loadVias>>
// Forma real de lo que devuelve usePicking (Task 16): pickAt para el clic,
// pickRegion para el lazo. Derivado del propio hook -- retiparlo a mano se
// desincroniza en silencio si PickingPass.tsx cambia la forma del retorno.
type PickerApi = ReturnType<typeof usePicking>

// Cuánto puede moverse el puntero entre presionar y soltar y seguir contando
// como clic. Calibrable: 5 px absorbe el temblor de una mano sobre un trackpad
// sin tragarse un clic deliberado (una órbita real mueve decenas de píxeles).
const UMBRAL_CLIC_PX = 5
// Un dedo no es un trackpad: la yema rueda al levantarse y un toque limpio
// se mueve 6 a 10 px. 10 es la tolerancia de toque de MapLibre (tap_recognizer).
const UMBRAL_TOQUE_PX = 10
// Dos toques así de juntos acercan un paso: en el teléfono no hay botones de
// zoom. 300 ms y 30 px son los de MapLibre y 3DTilesRendererJS.
const DOBLE_TOQUE_MS = 300
const DOBLE_TOQUE_PX = 30

// Cuánto vale la marca que deja un marcador de capa al tocarlo. Entre su
// pointerdown y el click nativo del mismo gesto pasan milisegundos; un segundo
// es holgadísimo para eso y a la vez corto como para que una marca huérfana
// -- un arrastre que empezó sobre un marcador y no llegó a producir click --
// no se coma el clic siguiente.
const VIGENCIA_MARCADOR_MS = 1000

/**
 * Publica el store de la escena en `window.__escena` para que el E2E
 * (e2e/relieve.spec.ts) pueda recorrer la malla que se está dibujando y mover
 * la cámara. En desarrollo o con `?diagnostico=1`: `import.meta.env.DEV` es una constante que
 * Vite reemplaza al compilar. En producción el puente se activa solo con la URL de diagnóstico.
 *
 * Va con puente explícito y no leyendo `canvas.__r3f` desde el test: eso es
 * interno de react-three-fiber, no tiene contrato, y se rompe en silencio al
 * actualizar la librería -- dejando el test verde por la razón equivocada.
 */
function PuenteEscena () {
  const store = useStore()
  const gl = useThree(s => s.gl)
  // Cierra el cuadro ANTERIOR: se registra con la prioridad más negativa de
  // todas, así que corre antes que los controles (-1) y que el LOD (-0.75).
  // Es también el único momento en que renderer.info trae las cuentas de un
  // cuadro completo -- three lo reinicia al empezar cada render (autoReset).
  // Salvo bajo la sonda (scripts/perf-baseline.mjs): ella apaga el autoReset
  // y reinicia por su cuenta, así que ahí estos cinco salen en cero y las
  // cuentas buenas son las suyas.
  // Prioridad negativa a propósito: una positiva le quita a r3f el render
  // automático y el mapa se quedaría en negro (events-*.esm.js: `priority > 0`).
  const antes = useRef(0)
  useFrame(() => {
    // Cuánto pasó desde el cuadro DIBUJADO anterior. Con el bucle por demanda
    // eso no es "lo que tardó el cuadro": si nadie pidió dibujar, son los
    // segundos que el mapa estuvo quieto. Sirve para lo contrario de lo que
    // parece -- un tirón dentro de una ráfaga de cuadros sale aquí, pero un
    // valor enorme casi siempre es reposo, no lentitud.
    const ahora = performance.now()
    if (antes.current) telemetria.pone('cuadro.dt', +(ahora - antes.current).toFixed(1))
    antes.current = ahora
    telemetria.pone('gl.calls', gl.info.render.calls)
    telemetria.pone('gl.tris_k', Math.round(gl.info.render.triangles / 1000))
    telemetria.pone('gl.geometrias', gl.info.memory.geometries)
    telemetria.pone('gl.texturas', gl.info.memory.textures)
    telemetria.pone('gl.programas', gl.info.programs?.length ?? 0)
    telemetria.cerrarCuadro()
  }, -2)
  useEffect(() => {
    const w = window as unknown as { __escena?: unknown; __enu?: unknown; __telemetria?: unknown }
    w.__escena = store
    // La telemetría solo existe en diagnóstico: encenderla aquí es lo que
    // hace que en producción cada sube()/conjunto() salga en su primera línea.
    telemetria.reiniciar()
    telemetria.activa = true
    w.__telemetria = telemetria
    // El test sitúa la cámara por latitud/longitud (los sitios donde se
    // midieron las anomalías del DEM). Se expone la conversión de la app y no
    // se rehace en el test: dos implementaciones del mismo ENU se separan y el
    // test terminaría mirando a un kilómetro de donde cree.
    w.__enu = enuOf
    return () => {
      telemetria.activa = false
      telemetria.reiniciar()
      delete w.__escena; delete w.__enu; delete w.__telemetria
    }
  }, [store])
  return null
}

// Traduce el clic del DOM a un id de vía a través del id buffer (Task 16) y se
// lo pasa a App. Vive dentro de <Canvas> porque usePicking necesita
// gl/camera/size de useThree(). Además sube {pickAt, pickRegion} a un ref que
// sostiene App: el lazo se dibuja fuera del Canvas, en un SVG superpuesto
// (LassoOverlay.tsx) sin ningún padre común en el árbol de React salvo App --
// el ref es el único puente entre los dos.
function Picker (
  { positions, segIds, ways, index, normals, limites, onPick, onDobleToque, pickerRef }:
  {
    positions: Float32Array; segIds: Float32Array
    ways: Way[]; index: Uint32Array; normals: Int8Array
    limites: Float32Array
    onPick: (i: number | null, add: boolean) => void
    onDobleToque: () => void
    pickerRef: RefObject<PickerApi | null>
  },
) {
  const { pickAt, pickRegion } = usePicking({ positions, segIds, ways, index, normals, limites })
  const { gl, scene, invalidate } = useThree()

  useEffect(() => { pickerRef.current = { pickAt, pickRegion } }, [pickerRef, pickAt, pickRegion])

  useEffect(() => {
    const el = gl.domElement
    // Arrastrar para orbitar termina disparando `click` igual, en el punto
    // donde soltaste: sin umbral, mirar lo que acabas de seleccionar lo
    // borraba (el picking devuelve null sobre el terreno vacío y onPick con
    // add=false limpia). Visto de verdad en el navegador: 4.817 seleccionadas
    // -> una órbita -> nada. De paso ahorra un pase completo de picking por
    // cada órbita, que hoy se pagaba entero.
    let desde: { x: number; y: number } | null = null
    let dedo = false
    let toque = { t: 0, x: 0, y: 0 }
    const onDown = (ev: PointerEvent) => { desde = { x: ev.clientX, y: ev.clientY }; dedo = ev.pointerType === 'touch' }
    const onClick = (ev: MouseEvent) => {
      // Un clic que empezó sobre un marcador de capa abre su ficha y no toca las
      // vías: sin esto, mirar un hospital borraba la selección con la que
      // estabas trabajando. Es un freno aditivo -- no cambia nada de cómo se
      // eligen las vías, solo cuándo se pregunta.
      //
      // El marcador deja la MARCA DE TIEMPO de su pointerdown, no un booleano, y
      // se lee aquí antes que nada. Con un booleano habría que limpiarlo al
      // empezar cada gesto, y eso depende de si este listener corre antes o
      // después del de r3f sobre el mismo canvas -- r3f registra los suyos al
      // montar el Canvas, así que corre ANTES que este efecto y el borrado
      // llegaría justo después de que el sprite la levantó. Con el tiempo no
      // hay orden que valga: la marca o es de este gesto o ya caducó.
      const marca = scene.userData.marcadorTocado as number | undefined
      scene.userData.marcadorTocado = 0
      if (marca && performance.now() - marca < VIGENCIA_MARCADOR_MS) return
      if (desde && Math.hypot(ev.clientX - desde.x, ev.clientY - desde.y) > (dedo ? UMBRAL_TOQUE_PX : UMBRAL_CLIC_PX)) return
      if (dedo) {
        const ahora = performance.now()
        if (ahora - toque.t < DOBLE_TOQUE_MS &&
          Math.hypot(ev.clientX - toque.x, ev.clientY - toque.y) < DOBLE_TOQUE_PX) {
          // El segundo toque no elige nada: lo que había bajo el dedo ya lo
          // eligió el primero. El cuadro se pide aquí porque un toque quieto
          // no hace que OrbitControls dibuje.
          toque.t = 0
          onDobleToque()
          invalidate()
          return
        }
        toque = { t: ahora, x: ev.clientX, y: ev.clientY }
      }
      const r = el.getBoundingClientRect()
      const i = pickAt(ev.clientX - r.left, ev.clientY - r.top)
      // Con el dedo, un toque que no le atina a nada no borra la selección: a
      // escala de ciudad hay decenas de vías bajo un pulgar y fallar es lo
      // normal, no una orden. Vaciarla queda en la ✕ de la ficha.
      if (i == null && dedo) return
      onPick(i, ev.shiftKey)
    }
    el.addEventListener('pointerdown', onDown)
    el.addEventListener('click', onClick)
    return () => {
      el.removeEventListener('pointerdown', onDown)
      el.removeEventListener('click', onClick)
    }
  }, [gl, scene, invalidate, pickAt, onPick, onDobleToque])
  return null
}

// Armar la escena tarda decenas de segundos: un millón de vértices de relieve
// proyectados uno a uno a ENU, sus normales, y 450.261 segmentos de vía
// subidos a la GPU. Todo eso pasa DESPUÉS de que los datos llegaron, así que
// el "cargando" de la carga de red se apaga y quedan treinta segundos de
// pantalla vacía que se leen como que la aplicación se rompió. Este
// componente avisa cuando de verdad hay algo dibujado: useFrame no corre
// hasta que la escena está montada y r3f empezó su bucle.
function AvisaCuandoDibuja ({ onListo }: { onListo: () => void }) {
  const cuadros = useRef(0)
  useFrame(() => {
    // Al segundo cuadro, no al primero: el callback de useFrame corre ANTES
    // del render de ese cuadro, así que en el primero todavía no hay nada en
    // pantalla y el aviso se quitaría sobre un lienzo en blanco.
    cuadros.current++
    if (cuadros.current === 2) onListo()
  })
  return null
}

// Camino compartido entre "cargar al arrancar" (checkHandle recordó el handle
// de una sesión previa, con permiso vigente) y "el usuario acaba de elegir el
// archivo con el botón" -- pickFile() puede apuntar a un pci-tachira.json que
// YA trae datos (el archivo se versiona en git a propósito, spec §9: abrirlo
// en un clon o un perfil de navegador nuevo, con IndexedDB vacío, es el caso
// normal, no uno raro). store.loadJSON() ya distingue huérfanos (ids que ya no
// existen en la red, no se borran) de inválidos (valores fuera de dominio,
// normalizados) -- acá solo se avisan por separado, sin fundirlos en un solo
// número que no diría qué pasó con cada uno.
//
// 'ilegible' es su propio caso, no un null más: un archivo con contenido que
// no parsea NO se conecta para escritura -- si se conectara, la primera
// edición escribiría el store recién sembrado encima y borraría todo lo que
// había. El usuario ve el aviso, arregla la coma de más a mano y vuelve a
// elegir el archivo.
type AvisoCarga =
  | { tipo: 'ilegible'; detalle: string }
  | { tipo: 'carga'; orphans: number; invalid: number }

async function cargarDesdeArchivo (
  h: FileSystemFileHandle, store: AttrStore, ways: Way[],
): Promise<AvisoCarga | null> {
  let obj: unknown
  try { obj = await readJSON(h) } catch (e) {
    const detalle = (e as Error)?.message ?? String(e)
    console.error(`${h.name}: tiene contenido pero no se pudo leer como JSON -- no se conectó para escritura`, e)
    return { tipo: 'ilegible', detalle }
  }
  if (obj == null) return null    // archivo vacío/recién creado: nada que cargar
  const { orphans, invalid } = store.loadJSON(obj as any, ways)
  if (orphans.length) console.warn(
    `pci-tachira.json: ${orphans.length} id(s) huérfano(s) -- ya no existen en la red vial ` +
    '(probablemente OSM partió esa vía). No se borraron del archivo, decide tú qué hacer con ellos:', orphans)
  if (invalid.length) console.warn(
    `pci-tachira.json: ${invalid.length} registro(s) con un valor fuera de rango -- se normalizaron ` +
    'a "sin dato" en su campo para no pintarse como si fueran válidos:', invalid)
  if (!orphans.length && !invalid.length) return null
  return { tipo: 'carga', orphans: orphans.length, invalid: invalid.length }
}

function textoAviso (a: AvisoCarga | null): string | null {
  if (!a) return null
  if (a.tipo === 'ilegible') {
    return `El archivo tiene contenido pero no es JSON válido (${a.detalle}). No se conectó ` +
      'para escritura, para no sobrescribirlo: arréglalo a mano y vuelve a elegirlo.'
  }
  const partes: string[] = []
  if (a.orphans > 0) {
    partes.push(`${nf.format(a.orphans)} vía(s) del archivo ya no existen en la red. ` +
      'Se conservaron tal cual: decide tú qué hacer con ellas.')
  }
  if (a.invalid > 0) {
    partes.push(`${nf.format(a.invalid)} registro(s) traían un valor fuera de rango ` +
      'y quedaron como "sin dato" en ese campo.')
  }
  return partes.join(' ')
}

// Todo lo que el panel puede prender, en el orden en que se lista. Es también
// el orden en que capasAUrl escribe los ids, así que un enlace no cambia de
// texto según en qué orden hayas hecho clic.
const DISPONIBLES = [...CAPAS_FIJAS, ...CAPAS]

export default function App () {
  const [relieve, setRelieve] = useState<Relieve | null>(null)
  const [vias, setVias] = useState<Vias | null>(null)
  // Solo se pide al encender la capa "Municipios" (loadLimites, 1,66 MB) --
  // ver el efecto más abajo. null = todavía no se pidió.
  const [limites, setLimites] = useState<Float32Array | null>(null)
  // La fecha de la escena: de ella salen el sol, el cielo y las sombras. Se
  // puede pisar con ?hora= para mirar el mapa a otra altura de sol (sol.ts,
  // fechaDeEscena).
  const [date] = useState(() => fechaDeEscena(location.search))
  // Qué capas se dibujan. Nace de la URL para que un enlace reproduzca la
  // vista, y vuelve a la URL en cada cambio por la misma razón. El viejo
  // ?edificios=0 sigue funcionando: lo absorbe capasDesdeUrl como alias.
  const [visibles, setVisibles] = useState(() => capasDesdeUrl(location.search, DISPONIBLES))
  const alternarCapa = useCallback((id: string) => {
    setVisibles(v => {
      const s = new Set(v)
      if (!s.delete(id)) s.add(id)
      return s
    })
    // Si la capa que se apaga es la de la ficha abierta, la ficha se cierra
    // con ella: si no, describiría un rasgo de una capa que ya no se dibuja.
    setElegido(el => (el?.capa.id === id ? null : el))
  }, [])
  // replaceState y no pushState: prender una capa no es navegar, y llenar el
  // historial de pasos obligaría a dar doce veces "atrás" para salir del mapa.
  useEffect(() => {
    const q = capasAUrl(visibles, DISPONIBLES)
    // Se conservan los demás parámetros (?hora=, los que vengan): esto es
    // dueño de `capas` y `edificios`, de nada más.
    const p = new URLSearchParams(location.search)
    p.delete('capas'); p.delete('edificios')
    if (q) p.set('capas', new URLSearchParams(q).get('capas')!)
    const texto = p.toString()
    history.replaceState(null, '', texto ? `?${texto}` : location.pathname)
  }, [visibles])
  // Qué capas no cargaron, y por qué. Antes esto era un console.warn y nada
  // más: el botón quedaba encendido, el mapa no dibujaba nada, y el visitante
  // no tenía cómo distinguirlo de una capa sin rasgos cerca.
  const [fallos, setFallos] = useState<Record<string, string>>({})
  const anotarFallo = useCallback((id: string, error: string | null) => {
    setFallos(previos => {
      if (error === null) {
        if (!(id in previos)) return previos
        const { [id]: _, ...resto } = previos
        return resto
      }
      // Mismo objeto si el error no cambió: CapaPuntos puede reintentar y esto
      // se lee en cada render del panel.
      return previos[id] === error ? previos : { ...previos, [id]: error }
    })
  }, [])
  // La capa se guarda junto al rasgo porque la ficha necesita las dos cosas:
  // el rasgo trae los valores y la capa trae cómo se llama cada campo.
  const [elegido, setElegido] = useState<{ capa: Capa; rasgo: Rasgo } | null>(null)
  const [objetivo, setObjetivo] = useState<Encuadre | null>(null)
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const movil = usarMovil()
  const [lassoOn, setLassoOn] = useState(false)
  // La foto satelital, encendida de entrada: para decidir sobre una vía lo que
  // importa es si la calzada de la foto está partida, no de qué color pinta la
  // hipsometría esa cota. El botón existe para el caso contrario -- leer el
  // relieve sin que la foto lo tape.
  const [imagen, setImagen] = useState(true)
  // Calzada mojada. Apagada de entrada: el estado de una vía se evalúa en seco.
  const [lluvia, setLluvia] = useState(false)
  // Claro/oscuro del chrome. El hook ya deja `data-tema` puesto en la raíz
  // del documento -- acá solo se reparte a quien no vive del CSS: los
  // límites municipales (geometría de three, Task 4) y el minimapa (canvas
  // 2D, Step 6b).
  const { tema, alternar } = usarTema()
  const [q, setQ] = useState('')
  // Clave del resultado de búsqueda sobre el que está puesto el foco, y la
  // máscara de vías que ese resultado abarca. null = no hay foco, y el mapa
  // dibuja todo a plena opacidad.
  const [activa, setActiva] = useState<string | null>(null)
  const [enfoque, setEnfoque] = useState<Uint8Array | null>(null)
  // Se incrementa en cada notify() del store. Es lo que hace que la búsqueda
  // por condición y por procedencia (que leen el store, no `ways`) y la ficha
  // se recalculen después de guardar.
  const [storeVersion, setStoreVersion] = useState(0)
  // Handle del archivo en disco (Task 21): null hasta que checkHandle() lo
  // recuerde de una sesión previa (con permiso vigente) o el usuario lo elija
  // con el botón. Vive en React, no dentro de persist.ts, porque useAutosave
  // (más abajo) tiene que re-suscribirse cuando cambia.
  const [handle, setHandle] = useState<FileSystemFileHandle | null>(null)
  // Handle recordado en IndexedDB cuyo permiso el navegador olvidó: distinto
  // de `handle` a propósito -- este NO se pasa a useAutosave (nadie debe
  // autoguardar sobre un archivo sin autorización vigente). Solo existe para
  // que la interfaz ofrezca un botón de reconectar; se vacía en cuanto se
  // conecta algo (por reconexión o por elegir un archivo nuevo).
  const [pendingHandle, setPendingHandle] = useState<FileSystemFileHandle | null>(null)
  const [avisoCarga, setAvisoCarga] = useState<AvisoCarga | null>(null)
  const [dibujado, setDibujado] = useState(false)
  const [errorCarga, setErrorCarga] = useState<string | null>(null)
  // Cuánto terreno mide la pantalla ahora mismo, y el puente para pedirle un
  // acercamiento a la cámara desde los botones. Los dos los rellena <Vista>,
  // que vive dentro del Canvas -- ver scene/Camera.tsx.
  const [escala, setEscala] = useState<Escala | null>(null)
  const vista = useRef<ApiVista | null>(null)
  const acercarUnPaso = useCallback(() => vista.current?.acercar(), [])
  // La otra dirección del mismo puente: el minimapa deja acá su función de
  // repintado y <Vista> la llama en cada cuadro. No pasa por estado de React a
  // propósito -- ver el comentario en scene/Camera.tsx.
  const mirilla = useRef<((m: Mirilla) => void) | null>(null)
  // Único puente entre el SVG del lazo (fuera del Canvas) y pickRegion
  // (dentro): <Picker> lo rellena en un useEffect al montarse/actualizarse.
  const pickerRef = useRef<PickerApi | null>(null)
  // Tercer puente del mismo tipo: la foto trazada se dispara desde la botonera
  // (DOM) pero se arma con la escena y la cámara, que solo existen dentro del
  // Canvas. <Foto> rellena el ref; el progreso vuelve por estado de React
  // porque lo pinta un panel que sí vive en el DOM.
  const foto = useRef<ApiFoto | null>(null)
  const [estadoFoto, setEstadoFoto] = useState<EstadoFoto | null>(null)
  useEffect(() => {
    const inicio = performance.now()
    const falla = (error: unknown) => {
      const detalle = error instanceof Error ? error.message : String(error)
      console.error('map.boot.failed', error)
      setErrorCarga(detalle)
    }
    console.info('map.boot.start')
    loadRelieve().then(resultado => {
      console.info('map.boot.relieve', { ms: Math.round(performance.now() - inicio) })
      setRelieve(resultado)
    }).catch(falla)
    loadVias().then(resultado => {
      // `boundaries` sale en 0 salvo que la capa "Municipios" ya estuviera
      // encendida por la URL: limites-pos.bin se pide aparte (ver el efecto
      // de `limites` más abajo) y normalmente no ha llegado todavía acá.
      console.info('map.boot.loaded', {
        ms: Math.round(performance.now() - inicio),
        roads: resultado.roads.count,
        boundaries: limites ? limites.length / 6 : 0,
      })
      setVias(resultado)
    }).catch(falla)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // limites-pos.bin (1,66 MB) ya no viaja con la carga inicial: solo hace
  // falta si se enciende "Municipios" (capas.ts, porDefecto: false), así que
  // se pide la primera vez que la capa está prendida -- por defecto de la URL
  // o por un clic -- y se queda en memoria para no repetir el fetch.
  useEffect(() => {
    if (!visibles.has('municipios') || limites) return
    let vivo = true
    loadLimites().then(l => { if (vivo) setLimites(l) })
      .catch(error => console.error('no se pudo cargar limites-pos.bin', error))
    return () => { vivo = false }
  }, [visibles, limites])

  // Store y textura de atributos (Task 14) se crean una sola vez por carga de
  // datos: 26.712 registros viven fuera de React a propósito (ver store.ts),
  // la escena los relee vía onChange, no por re-render de componentes.
  const { store, attr } = useMemo(() => {
    if (!vias) return { store: null, attr: null }
    const s = new AttrStore(vias.roads.ways)
    const sembradas = s.seedFromSurface()
    console.log(`${sembradas} vías con tipo sembrado desde surface`)
    return { store: s, attr: new AttrTexture(s) }
  }, [vias])

  useEffect(() => {
    if (!store) return
    store.onChange(() => setStoreVersion(v => v + 1))
  }, [store])

  // Al arrancar, si hubo un archivo elegido en una sesión previa, checkHandle()
  // lo recuerda de IndexedDB y solo CONSULTA el permiso (queryPermission, sin
  // gesto de usuario: requestPermission exige uno real, y llamarlo acá, sin
  // ningún clic de por medio, devolvía el estado vigente sin preguntar nada
  // tras un reinicio del navegador). Si el permiso sigue vigente (ej. un F5,
  // que sí lo conserva), se restaura solo; si no, se deja en `pendingHandle`
  // para que el botón de reconectar pida el permiso de verdad.
  //
  // setHandle va al FINAL, después de cargarDesdeArchivo -- no al principio --
  // porque ese propio loadJSON() sube storeVersion (notify()): si el handle ya
  // fuera visible para useAutosave en ese momento, vería el handle nuevo y la
  // subida de versión juntos en la misma vuelta y los tomaría por una edición
  // real, que es justo el "se guardó solo por abrir la app" que el debounce
  // existe para evitar.
  useEffect(() => {
    if (!store || !vias) return
    checkHandle().then(async res => {
      if (!res) return
      if (!res.granted) { setPendingHandle(res.handle); return }
      const aviso = await cargarDesdeArchivo(res.handle, store, vias.roads.ways)
      setAvisoCarga(aviso)
      if (aviso?.tipo === 'ilegible') return   // no conectar: el autoguardado lo sobrescribiría
      setHandle(res.handle)
    })
  }, [store, vias])

  const estadoGuardado = useAutosave(store, handle, storeVersion)

  // El índice del buscador se arma una vez por carga de datos: agrupa las
  // 26.712 vías en 29 municipios, unos miles de nombres y 6 rodaduras, y a
  // partir de ahí cada tecla compara contra esa lista corta.
  const indice = useMemo(() => (vias ? indexar(vias.roads.ways) : null), [vias])

  const grupos = useMemo(() => {
    if (!vias || !store || !indice) return []
    return buscar(q, indice, vias.roads.ways, store)
    // storeVersion entra en las dependencias porque los grupos de condición y
    // de procedencia se calculan contra el store: una edición cambia lo que
    // devuelve la misma consulta, sin que la consulta cambie.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, indice, vias, store, storeVersion])

  // La selección y el foco son máscaras aparte, no datos de la vía: se
  // repintan sin pasar por store.set() (eso marcaría fecha/procedencia como si
  // fuera una edición real). Suben juntas en un solo refresh(): si cada una
  // llamara por su cuenta, la segunda pisaría a la primera con los valores por
  // defecto. `enfoque` en null significa "todo enfocado", que es lo que
  // AttrTexture.refresh() entiende por el argumento ausente.
  useEffect(() => {
    if (!store || !attr) return
    const sel = new Uint8Array(store.length)
    for (const i of selected) sel[i] = 1
    attr.refresh(enfoque ?? undefined, sel)
  }, [store, attr, enfoque, selected, storeVersion])

  const seleccion = useMemo(() => Array.from(selected), [selected])
  const registro = store && seleccion.length === 1 ? store.get(seleccion[0]) : null

  // add=true (shift-clic) agrega; add=false reemplaza, y en el vacío limpia.
  // No toca el foco: seguir trabajando dentro del municipio que buscaste es lo
  // normal, y apagarle la atenuación al primer clic obligaría a buscarlo otra
  // vez para recuperarla.
  const onPick = useCallback((i: number | null, add: boolean) => {
    setSelected(prev => {
      if (add) {
        if (i == null) return prev
        return new Set(prev).add(i)
      }
      return i == null ? new Set() : new Set([i])
    })
  }, [])

  // El lazo siempre agrega (como el shift-clic), nunca reemplaza la selección
  // previa. El readback ocurre acá, al soltar -- nunca durante el arrastre,
  // que en LassoOverlay solo dibuja el polígono en SVG (gratis).
  const onLassoFinish = useCallback((pts: Pt[]) => {
    const picker = pickerRef.current
    if (!picker) { console.warn('lazo: pickRegion aún no está listo, se ignora este trazo'); return }
    const xs = pts.map(p => p.x)
    const ys = pts.map(p => p.y)
    // bbox en enteros de píxel de pantalla, acotado al viewport: un arrastre
    // que sale de la ventana (el navegador sigue mandando mousemove fuera del
    // área cliente) no debe pedirle a pickRegion un buffer desproporcionado.
    const x0 = Math.max(0, Math.floor(Math.min(...xs)))
    const y0 = Math.max(0, Math.floor(Math.min(...ys)))
    const x1 = Math.min(window.innerWidth, Math.ceil(Math.max(...xs)))
    const y1 = Math.min(window.innerHeight, Math.ceil(Math.max(...ys)))
    const rect = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    if (rect.w <= 0 || rect.h <= 0) return
    const ids = picker.pickRegion(rect, (px, py) => pointInLasso(px, py, pts))
    setSelected(prev => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
  }, [])

  // Elegir un resultado hace tres cosas a la vez, y las tres son la misma
  // intención: enfocar (el resto del mapa se atenúa), volar hasta lo que
  // abarca, y dejarlo seleccionado. Lo tercero es lo que convierte una
  // búsqueda en un lote editable, sin tener que redibujar con el lazo una
  // forma que acabas de nombrar -- que es el trabajo de esta aplicación.
  const onElegir = useCallback((r: Resultado) => {
    if (!store || !vias) return
    const m = new Uint8Array(store.length)
    for (const i of r.ids) m[i] = 1
    setEnfoque(m)
    setActiva(r.clave)
    setSelected(new Set(r.ids))
    const e = idsCenterAndSpan(vias.positions, vias.index, r.ids)
    if (e) setObjetivo(e)
  }, [store, vias])

  const onQ = useCallback((s: string) => {
    setQ(s)
    // Borrar la búsqueda apaga la atenuación, pero NO la selección: lo
    // seleccionado es memoria del usuario (puede haberlo armado a clics) y
    // este repo no descarta esa clase de estado en silencio en ningún otro
    // sitio. La ficha sigue abierta, con su botón para soltarla.
    if (!s.trim()) { setActiva(null); setEnfoque(null) }
  }, [])

  // Único llamador de store.set() en la app. Le pasa el lote entero de una
  // vez, nunca un for por vía -- set() ya normaliza y notifica una sola vez
  // por lote (store.ts); con selecciones de miles, notificar por elemento es
  // la diferencia entre instantáneo y colgado.
  //
  // Ya no hace falta intersectar la selección con ninguna máscara antes de
  // escribir. Esa intersección existía porque el panel de filtros escondía
  // vías de verdad y una selección hecha con un filtro permisivo sobrevivía a
  // uno que la ocultaba: "aplicar" escribía sobre miles de vías que no estaban
  // en pantalla. Ahora no hay nada oculto -- lo que queda fuera del foco se
  // dibuja más tenue, pero se dibuja -- y la ficha declara cuántas son y cómo
  // se reparten por municipio antes de que toques el botón.
  const onAplicar = useCallback((patch: Partial<Registro>) => {
    if (!store || seleccion.length === 0) return
    store.set(seleccion, patch)
  }, [store, seleccion])

  const onPickFile = useCallback(async () => {
    if (!store || !vias) return
    // Firefox no implementa la File System Access API (spec §9): ahí la app no
    // se rompe, solo pierde el autoguardado directo a disco y cae a descargar
    // el archivo para reemplazarlo a mano.
    if (!isFsAccessSupported()) { downloadJSON(store.toJSON()); return }
    let h: FileSystemFileHandle | null = null
    // Cancelar el diálogo rechaza con AbortError: no es un error real (ningún
    // dato se tocó todavía), así que no se reporta; otro rechazo (ej. permiso
    // denegado) sí, porque ese sí explica por qué "no pasó nada".
    try { h = await pickFile() } catch (e) {
      if ((e as any)?.name !== 'AbortError') console.error('no se pudo elegir el archivo', e)
    }
    if (!h) return
    const aviso = await cargarDesdeArchivo(h, store, vias.roads.ways)
    setAvisoCarga(aviso)
    setPendingHandle(null)
    if (aviso?.tipo === 'ilegible') return   // no conectar: el autoguardado lo sobrescribiría
    setHandle(h)
  }, [store, vias])

  // Único llamador de reconnectHandle() -- vive detrás de un clic real, que es
  // el único lugar donde requestPermission() de verdad le pregunta algo al
  // usuario (ver persist.ts). Si el navegador deniega, se limpia pendingHandle
  // igual: insistir con el mismo handle no cambiaría nada, y el botón de
  // archivo sigue disponible para elegir de cero.
  const onReconectar = useCallback(async () => {
    if (!pendingHandle || !store || !vias) return
    const ok = await reconnectHandle(pendingHandle)
    if (!ok) {
      console.warn('permiso denegado para el archivo recordado -- elige el archivo de nuevo')
      setPendingHandle(null)
      return
    }
    const aviso = await cargarDesdeArchivo(pendingHandle, store, vias.roads.ways)
    setAvisoCarga(aviso)
    setPendingHandle(null)
    if (aviso?.tipo === 'ilegible') return
    setHandle(pendingHandle)
  }, [pendingHandle, store, vias])

  if (errorCarga) return <Cargando titulo="No se pudo cargar el mapa" detalle={errorCarga} />
  if (!relieve) return <Cargando titulo="Cargando el relieve" detalle="terrain.json y municipios.json: menos de 1 MB." />

  // el terreno vive en ENU local centrado en ORIGIN (bbox ~147×129 km,
  // Task 11): [0, 55000, 100000] queda a ~114 km del centroide, ~29° sobre el
  // horizonte. Verificado visualmente: a ese ángulo se ve el relieve completo
  // con buen contraste hipsométrico. Dos alternativas probadas y descartadas:
  // a 90 km de altura (fuera del topRadius de 60 km de la atmósfera
  // precalculada) el cielo sale apagado; a 12° de rasante la neblina de
  // AerialPerspective satura el terreno entero.
  return (
    <>
      {/* shadows="percentage" = PCFShadowMap, y no es una elección de sabor:
          three 0.185 deprecó PCFSoftShadowMap y lo degrada a PCF de todos
          modos ("PCFSoftShadowMap has been deprecated. Using PCFShadowMap
          instead", visto en la consola de Chrome), así que pedir "soft" solo
          añadía un aviso por cuadro.
          VSM tampoco sirve acá, por una razón concreta: con VSM todo receptor
          de sombra pasa a ser también emisor (así lo documenta three), y eso
          anularía el corte por distancia de TerrainLod -- el relieve entero
          volvería a los tres shadow maps y con él la caída a 20 fps. */}
      {/* dpr topado a 1,5. Sin el prop, r3f sube hasta 2x el devicePixelRatio
          (node_modules/@react-three/fiber/dist/events-156d8d12.esm.js:15715,
          `dpr = [1, 2]`): en un monitor que reporta 2 son CUATRO veces los
          pixeles, multiplicado por los tres pases de pantalla completa del
          composer. MiniMapa.tsx:54 ya lo topaba a mano; el Canvas se habia
          quedado con el default.
          Calibrable, y es lo primero que hay que medir con el A/B de siempre:
          si sobra GPU, subirlo antes que tocar cualquier otra cosa. */}
      {/* frameloop="demand": no se dibuja un cuadro si nadie lo pide. Un mapa
          pasa la mayor parte del tiempo quieto, y quieto este dibujaba igual
          sus 150 a 618 draw calls sesenta veces por segundo -- medido con la
          sonda, 3,6 a 5,3 ms de CPU por cuadro sin que cambiara un píxel. Eso
          es ventilador, batería y una GPU que otras pestañas no tienen.
          Lo que sí pide cuadro, y es donde está el riesgo de que algo se
          congele: OrbitControls (solo, en su evento change), cualquier
          re-render de React dentro del Canvas, la animación de vuelo y el tope
          de altura (Camera.tsx), la transición de lluvia (Roads.tsx), y cada
          tesela de relieve o de foto que llega, más el presupuesto de nodos
          cuando se gasta entero (TerrainLod.tsx). El trazador de Foto lleva su
          propio rAF y no depende de este bucle. */}
      <Canvas frameloop="demand" shadows="percentage" dpr={movil ? [1, 1.25] : [1, 1.5]} camera={{ position: [0, 55000, 100000], near: 10, far: 2_000_000, fov: 45 }}>
        {(import.meta.env.DEV || new URLSearchParams(location.search).get('diagnostico') === '1') && <PuenteEscena />}
        <Suspense fallback={null}>
          <Sky date={date} />
          <TerrainLod meta={relieve.terrain} municipios={relieve.municipios} imagen={imagen}
            date={date} />
          {visibles.has('municipios') && limites && limites.length > 0 && (
            <LimitesMunicipales posiciones={limites} oscuro={tema === 'oscuro'} />
          )}
          {/* Todo lo de acá abajo quiere la red vial (vias.*): sin ella no hay
              nada que dibujar, pickear o buscar, así que espera a la segunda
              carga en vez de romperse contra un vias == null. */}
          {vias && (
            <>
              {CAPAS.filter(c => visibles.has(c.id) && c.geometria === 'punto').map(c => (
                <CapaPuntos key={c.id} capa={c} grid={vias.terrainGrid} meta={relieve.terrain} onFallo={anotarFallo}
                  onElegir={(capa, rasgo) => setElegido({ capa, rasgo })} />
              ))}
              {visibles.has('edificios') && <Buildings />}
              {visibles.has('edificios') && <Piezas />}
              {visibles.has('edificios') && <SombrasEdificios date={date} />}
              {attr && (
                <Roads
                  positions={vias.positions} segIds={vias.segIds} index={vias.index}
                  ways={vias.roads.ways} attr={attr} normals={vias.normals} date={date}
                  lluvia={lluvia} juntas={vias.juntas} pci={visibles.has('pci')}
                />
              )}
              <Picker
                positions={vias.positions} segIds={vias.segIds}
                ways={vias.roads.ways} index={vias.index} normals={vias.normals}
                limites={vias.juntas.limites}
                onPick={onPick} onDobleToque={acercarUnPaso} pickerRef={pickerRef}
              />
            </>
          )}
          {/* enabled=false mientras el lazo está activo: arrastrar para dibujar
              y arrastrar para orbitar son el mismo gesto -- si OrbitControls
              también escucha, el lazo sale torcido y la vista se mueve sola. */}
          {/* Radio inicial; Vista lo ajusta cada cuadro a la altura mínima
              sobre el terreno, que no equivale a la distancia al target. */}
          {/* En el teléfono la gramática es la de un mapa y no la de un visor
              3D (three/examples MapControls, MapLibre): un dedo panea sobre el
              suelo -- es el gesto que pone la vía bajo el pulgar --, y dos
              dedos acercan y giran. Panear sobre el plano y no sobre la
              pantalla: en oblicuo, arrastrar hacia arriba tiene que avanzar
              por el terreno, no subir el centro hacia el cielo. */}
          <OrbitControls makeDefault minDistance={30} maxDistance={400000} enabled={!lassoOn}
            {...(movil ? { touches: { ONE: TOUCH.PAN, TWO: TOUCH.DOLLY_ROTATE }, screenSpacePanning: false } : {})} />
          <FlyTo objetivo={objetivo} />
          <Vista api={vista} onEscala={setEscala} mirilla={mirilla} />
          <AvisaCuandoDibuja onListo={() => setDibujado(true)} />
          <Foto api={foto} date={date} onEstado={setEstadoFoto} />
        </Suspense>
      </Canvas>

      {!dibujado && (
        // Ya no menciona tramos de vía: a esta altura la red vial puede ni
        // haber llegado (loadVias corre aparte de loadRelieve) -- lo único
        // que de verdad tarda acá es la malla del relieve.
        <Cargando titulo="Armando el relieve"
          detalle="Un millón de puntos de elevación. Tarda unos segundos." />
      )}

      <LassoOverlay active={lassoOn} onFinish={onLassoFinish} />

      {/* El buscador trabaja sobre la red vial (indice, grupos, la ficha): sin
          vias no tiene qué mostrar, así que aparece con ella. */}
      {vias && (
        <SearchPanel
          q={q} onQ={onQ} grupos={grupos} activa={activa} onElegir={onElegir}
          ficha={seleccion.length > 0
            ? (
              <Ficha
                ways={vias.roads.ways} seleccion={seleccion} registro={registro}
                onCerrar={() => setSelected(new Set())} onAplicar={onAplicar}
              />
            )
            : null}
        />
      )}

      <MapControls
        capas={[
          ...CAPAS_FIJAS.map(c => ({ id: c.id, nombre: c.nombre, fallo: c.id === 'municipios' && limites !== null && limites.length === 0 ? 'Falta limites-pos.bin en el Release de datos' : undefined })),
          ...CAPAS.map(c => ({ id: c.id, nombre: c.nombre, color: c.color, fallo: fallos[c.id] })),
        ]}
        visibles={visibles}
        onCapa={alternarCapa}
        lazo={lassoOn}
        onLazo={() => setLassoOn(o => !o)}
        imagen={imagen}
        onImagen={() => setImagen(v => !v)}
        oscuro={tema === 'oscuro'}
        onTema={alternar}
        lluvia={lluvia}
        onLluvia={() => setLluvia(v => !v)}
        // Un Encuadre nuevo en cada clic: el efecto de <FlyTo> depende de la
        // identidad del objeto, así que reusar uno haría que el botón
        // funcionara una sola vez por sesión.
        onEncuadrar={() => setObjetivo(bboxCenterAndSpan(BBOX))}
        onAcercar={() => vista.current?.acercar()}
        onAlejar={() => vista.current?.alejar()}
        onFoto={() => foto.current?.tomar()}
        movil={movil}
      />

      {elegido && (
        <div style={{ position: 'fixed', left: borde('left'), top: borde('top'), zIndex: 21, maxWidth: 'calc(100vw - 24px)' }}>
          <FichaRasgo capa={elegido.capa} rasgo={elegido.rasgo}
            onCerrar={() => setElegido(null)} />
        </div>
      )}

      <PanelFoto estado={estadoFoto} onCancelar={() => {
        foto.current?.cancelar()
        // El panel se cierra ya, sin esperar a que el trazador llegue a su
        // próximo respiro: cancelar tiene que sentirse inmediato. El trazado
        // se entera en el siguiente cuadro y se descarta sin descargar nada.
        setEstadoFoto(null)
      }} />

      {/* Se monta cuando tiene su rejilla (terrain.bin llega con vias):
          mientras tanto no dibuja nada, así que ni se monta. */}
      {vias && !movil && (
        <MiniMapa
          grid={vias.terrainGrid} meta={relieve.terrain} municipios={relieve.municipios}
          mirilla={mirilla} onIr={p => vista.current?.irA(p)} tema={tema}
        />
      )}

      {movil
        ? (
          // En el teléfono no caben tres cosas en el borde inferior: la escala
          // y el crédito se apilan a la izquierda y dejan la derecha a la
          // botonera (44 px + márgenes = 76).
          <div style={{
            position: 'fixed', left: borde('left'), bottom: borde('bottom'), zIndex: 20,
            maxWidth: 'calc(100vw - 92px)', display: 'flex', flexDirection: 'column',
            alignItems: 'flex-start', gap: 6, pointerEvents: 'none',
          }}>
            <BarraEscala escala={escala} enColumna />
            <Atribucion imagen={imagen} enColumna />
          </div>
        )
        : (
          <>
            <BarraEscala escala={escala} />
            <Atribucion imagen={imagen} />
          </>
        )}

      {/* showSaveFilePicker no existe en un navegador de teléfono
          (persist.ts lo detecta): el botón no tendría a dónde guardar. */}
      {!movil && <BarraArchivo
        nombre={handle?.name ?? null}
        estado={handle ? estadoGuardado : null}
        pendiente={pendingHandle?.name ?? null}
        avisar={textoAviso(avisoCarga)}
        onElegir={onPickFile}
        onReconectar={onReconectar}
      />}
    </>
  )
}

function Cargando ({ titulo, detalle }: { titulo: string; detalle: string }) {
  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 30, display: 'grid', placeItems: 'center',
      background: T.fondoSuave, fontFamily: T.fuente,
    }}>
      <div style={{ display: 'grid', gap: 6, justifyItems: 'center', textAlign: 'center', padding: 24 }}>
        <strong style={{ fontSize: 16, fontWeight: 500, color: T.texto }}>{titulo}</strong>
        <span style={{ fontSize: 13, color: T.texto2, maxWidth: 340 }}>{detalle}</span>
      </div>
    </div>
  )
}
