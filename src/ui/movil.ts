import { useSyncExternalStore } from 'react'

// Teléfono = pantalla angosta. No se mira el puntero: una tableta con teclado
// o un portátil táctil tienen sitio para el chrome de escritorio, y un
// escritorio con la ventana estrecha no lo tiene. Calibrable: 640 px deja
// fuera las tabletas en vertical (768) y dentro cualquier teléfono apaisado
// que no pase de ahí.
export const CONSULTA_MOVIL = '(max-width: 640px)'

const suscribir = (aviso: () => void) => {
  const m = matchMedia(CONSULTA_MOVIL)
  m.addEventListener('change', aviso)
  return () => m.removeEventListener('change', aviso)
}

export const usarMovil = () =>
  useSyncExternalStore(suscribir, () => matchMedia(CONSULTA_MOVIL).matches, () => false)

/** Margen de un borde de pantalla más lo que ocupa la muesca o la barra de
 * gestos del teléfono. Con viewport-fit=cover (index.html) el lienzo llega
 * hasta el borde físico y el chrome tiene que apartarse él solo. */
export const borde = (lado: 'top' | 'right' | 'bottom' | 'left', px = 12) =>
  `calc(${px}px + env(safe-area-inset-${lado}, 0px))`
