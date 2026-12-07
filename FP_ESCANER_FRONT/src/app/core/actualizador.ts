import { PluginListenerHandle, registerPlugin } from '@capacitor/core';

/** EXTRA_STATUS de PackageInstaller (llega en el evento 'instalacion'). */
export const INSTALACION = {
  /** Android 11 o menos (o falta el permiso): se abrió el diálogo «¿Actualizar?». */
  PENDIENTE_USUARIO: -1,
  OK: 0,
  FALLO: 1,
  BLOQUEADA: 2,
  /** Alguien tocó «Cancelar» en el diálogo. */
  CANCELADA: 3,
  /** APK dañado. */
  INVALIDA: 4,
  /** Firmado con OTRA llave que el instalado: Android nunca lo aceptará como actualización. */
  CONFLICTO: 5,
  SIN_ESPACIO: 6,
  INCOMPATIBLE: 7,
} as const;

/** Plugin nativo (android/.../plugins/actualizador): descarga e instala el APK. */
export interface ActualizadorPlugin {
  estado(): Promise<{
    versionName: string;
    versionCode: number;
    sdk: number;
    puedeInstalar: boolean;
    puedeReabrir: boolean;
  }>;
  /** Baja el APK a disco (reanuda si quedó a medias). tamano = bytes esperados. */
  descargar(o: { url: string; nombre: string; tamano?: number }): Promise<{ ruta: string; bytes: number }>;
  /** Se lo entrega a Android; el resultado llega por el evento 'instalacion'. */
  instalar(o: { ruta: string }): Promise<void>;
  /** Borra los APK descargados. */
  limpiar(): Promise<void>;
  abrirPermisoInstalar(): Promise<void>;
  abrirPermisoReabrir(): Promise<void>;
  addListener(
    evento: 'progreso',
    fn: (p: { recibidos: number; total: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    evento: 'instalacion',
    fn: (r: { estado: number; mensaje: string | null }) => void,
  ): Promise<PluginListenerHandle>;
}

export const Actualizador = registerPlugin<ActualizadorPlugin>('Actualizador');
