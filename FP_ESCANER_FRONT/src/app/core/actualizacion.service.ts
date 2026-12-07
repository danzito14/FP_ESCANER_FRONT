import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';

import { Actualizador, INSTALACION } from './actualizador';
import { APP_VERSION } from './constants/version';
import { LogService } from './log.service';
import { PlatformService } from '../service/platform';

/** Tienda interna (SL-Store). Lista pública de APKs en /api/apks. */
const STORE_URL = 'https://slstore.slagricola.cloud';
/**
 * Nombre con el que se sube el APK a SL Store: SL_Asistencias_<APP_VERSION>.apk
 * (el build de release ya sale así). Para frenar una versión basta con ocultarla
 * o borrarla en SL Store: la lista pública deja de mostrarla.
 */
const PATRON_APK = /^SL_Asistencias_(\d+(?:\.\d+){1,3})\.apk$/i;

/** Cada cuánto se consulta la tienda (además: al arrancar, al volver internet y al volver a primer plano). */
const INTERVALO_MS = 30 * 60_000;
/** Con la red intermitente, el aviso de "volvió internet" llega muchas veces: no consultar más seguido que esto. */
const MIN_ENTRE_CONSULTAS_MS = 2 * 60_000;
/** Se instala solo cuando el equipo lleva este tiempo sin escaneos ni toques. */
const QUIETO_MS = 5 * 60_000;
/** Si alguien canceló el diálogo de instalar (Android 11-), no volver a preguntar antes de esto. */
const REINTENTO_MS = 2 * 60 * 60_000;
/** Versión que Android rechazó (otra firma / APK dañado): no se reintenta hasta que salga otra. */
const KEY_RECHAZADA = 'actualizacion_rechazada';

export type EstadoActualizacion =
  | 'inactivo'
  | 'buscando'
  | 'al-dia'
  | 'descargando'
  | 'lista'
  | 'instalando'
  | 'error';

export interface VersionTienda {
  version: string;
  nombre: string;
  url: string;
  tamano: number;
}

/** Compara versiones "a.b.c.d" numéricamente (lo que falta cuenta como 0). */
export function compararVersiones(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/**
 * Auto-actualización del APK Android desde SL Store.
 *
 * "Escuchar" la tienda = consultarla: al arrancar, cada 30 min, al volver internet y
 * al volver la app a primer plano. Si hay un SL_Asistencias_<versión>.apk más nuevo
 * que APP_VERSION, lo baja en segundo plano (reanudable, la señal en campo es mala) y
 * lo instala cuando el equipo lleva 5 min sin uso, para no cortar una fila de
 * escaneo ni un enrolamiento. Android 12+ instala sin preguntar; Android 11 (la Tab A)
 * muestra el diálogo del sistema y alguien debe tocar «Actualizar».
 */
@Injectable({ providedIn: 'root' })
export class ActualizacionService {
  private readonly plataforma = inject(PlatformService);
  private readonly router = inject(Router);
  private readonly log = inject(LogService);

  /** Solo el APK Android se auto-actualiza (la web la sirve Nginx; escritorio tiene su instalador). */
  readonly activo = this.plataforma.isNative && Capacitor.getPlatform() === 'android';
  readonly versionInstalada = APP_VERSION;

  readonly estado = signal<EstadoActualizacion>('inactivo');
  /** Versión más nueva publicada en SL Store (aunque sea la instalada). */
  readonly enTienda = signal<string | null>(null);
  /** Versión nueva que se está bajando / instalando. */
  readonly disponible = signal<VersionTienda | null>(null);
  /** 0..100 de la descarga. */
  readonly progreso = signal(0);
  readonly error = signal<string | null>(null);
  readonly ultimaRevision = signal<Date | null>(null);
  readonly permisos = signal<{ instalar: boolean; reabrir: boolean; sdk: number } | null>(null);

  readonly descripcion = computed(() => {
    const v = this.disponible()?.version;
    switch (this.estado()) {
      case 'inactivo': return 'Sin revisar todavía';
      case 'buscando': return 'Buscando en SL Store…';
      case 'al-dia': return 'Al día';
      case 'descargando': return `Descargando ${v} (${this.progreso()}%)`;
      case 'lista': return `${v} descargada: se instala cuando el equipo esté libre`;
      case 'instalando': return `Instalando ${v}…`;
      case 'error': return 'Error (ver detalle)';
    }
  });

  /** APK ya descargado de `disponible`, listo para instalar. */
  private ruta: string | null = null;
  private ultimaActividad = Date.now();
  private ultimaConsulta = 0;
  private noPreguntarHasta = 0;
  private revisando = false;
  private iniciado = false;

  /** Arranca la escucha (idempotente; no hace nada fuera del APK Android). Llamar una vez desde App. */
  iniciar(): void {
    if (this.iniciado || !this.activo) return;
    this.iniciado = true;

    void Actualizador.addListener('progreso', (p) => {
      if (p.total > 0) this.progreso.set(Math.min(100, Math.floor((p.recibidos / p.total) * 100)));
    });
    void Actualizador.addListener('instalacion', (r) => this.alResultado(r.estado, r.mensaje));

    setTimeout(() => void this.revisar(), 15_000); // deja arrancar primero la cámara y el roster
    setInterval(() => void this.revisar(), INTERVALO_MS);
    void Network.addListener('networkStatusChange', (st) => {
      if (st.connected) void this.revisar();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      void this.refrescarPermisos(); // pudo volver de Ajustes tras dar un permiso
      void this.revisar();
    });
    // Un toque cuenta como "en uso": no se instala encima de alguien que está operando.
    document.addEventListener('pointerdown', () => this.marcarActividad(), { capture: true, passive: true });
    // Con el APK ya bajado, se revisa cada minuto si el equipo quedó libre.
    setInterval(() => void this.intentarInstalar(), 60_000);
    void this.refrescarPermisos();
  }

  /** Lo llaman los escáneres en cada registro: mientras haya fila, no se instala. */
  marcarActividad(): void {
    this.ultimaActividad = Date.now();
  }

  /** Consulta SL Store y, si hay versión nueva, la baja. `forzar` = botón «Buscar ahora». */
  async revisar(forzar = false): Promise<void> {
    if (!this.activo || this.revisando) return;
    if (this.estado() === 'descargando' || this.estado() === 'instalando') return;
    if (!forzar && Date.now() - this.ultimaConsulta < MIN_ENTRE_CONSULTAS_MS) return;
    this.revisando = true;
    this.ultimaConsulta = Date.now();
    try {
      if (!(await Network.getStatus()).connected) {
        if (forzar) this.fallo('revisar', new Error('Sin internet'));
        return;
      }
      if (!this.ruta) this.estado.set('buscando');

      const ultima = await this.consultarTienda();
      this.ultimaRevision.set(new Date());
      this.enTienda.set(ultima?.version ?? null);
      this.error.set(null);

      if (!ultima || compararVersiones(ultima.version, APP_VERSION) <= 0) {
        // Al día (o retiraron la versión nueva de la tienda): fuera lo descargado.
        this.disponible.set(null);
        this.ruta = null;
        this.estado.set('al-dia');
        await Actualizador.limpiar();
        return;
      }
      if (ultima.version === this.rechazada()) {
        this.disponible.set(null);
        this.ruta = null;
        await Actualizador.limpiar();
        this.fallo(
          'instalar',
          new Error(`Android rechazó la ${ultima.version}; se espera a que publiquen otra versión.`),
        );
        return;
      }

      if (this.disponible()?.version !== ultima.version) this.ruta = null; // salió otra más nueva
      this.disponible.set(ultima);
      if (!this.ruta) await this.descargar(ultima);
      this.estado.set('lista');
      void this.intentarInstalar();
    } catch (err) {
      if (this.ruta) {
        // Falló solo la consulta y el APK ya está bajado: se sigue esperando para instalar.
        this.estado.set('lista');
        this.log.warn(`⚠ SL Store no respondió: ${this.mensaje(err)}`);
      } else {
        this.fallo('revisar', err);
      }
    } finally {
      this.revisando = false;
    }
  }

  /** Instala si hay APK listo y el equipo está libre. `ahora` = botón «Instalar ahora». */
  async intentarInstalar(ahora = false): Promise<void> {
    if (!this.ruta || this.estado() !== 'lista') return;
    if (!ahora && (this.ocupado() || Date.now() < this.noPreguntarHasta)) return;
    this.estado.set('instalando');
    this.log.info(`⤓ instalando la versión ${this.disponible()?.version}…`);
    try {
      // Android 12+: la app se cierra en unos segundos y vuelve con la versión nueva.
      // Android 11-: aparece el diálogo del sistema; el resultado llega a alResultado().
      await Actualizador.instalar({ ruta: this.ruta });
    } catch (err) {
      // Ni siquiera se pudo entregar a Android (p. ej. el archivo se borró): la próxima
      // revisión lo vuelve a validar/bajar, y no se reintenta antes de 2 h.
      this.ruta = null;
      this.noPreguntarHasta = Date.now() + REINTENTO_MS;
      this.fallo('instalar', err);
    }
  }

  async refrescarPermisos(): Promise<void> {
    if (!this.activo) return;
    try {
      const e = await Actualizador.estado();
      this.permisos.set({ instalar: e.puedeInstalar, reabrir: e.puedeReabrir, sdk: e.sdk });
    } catch {
      this.permisos.set(null); // APK sin el plugin nativo
    }
  }

  abrirPermisoInstalar(): Promise<void> {
    return Actualizador.abrirPermisoInstalar();
  }

  abrirPermisoReabrir(): Promise<void> {
    return Actualizador.abrirPermisoReabrir();
  }

  /** El SL_Asistencias_*.apk de versión más alta en la lista pública de SL Store. */
  private async consultarTienda(): Promise<VersionTienda | null> {
    const resp = await fetch(`${STORE_URL}/api/apks`, { cache: 'no-store' });
    if (!resp.ok) throw new Error(`SL Store HTTP ${resp.status}`);
    const lista = (await resp.json()) as Array<{
      source?: string;
      name?: string;
      url?: string;
      sizeBytes?: number;
    }>;
    let mejor: VersionTienda | null = null;
    for (const a of Array.isArray(lista) ? lista : []) {
      // 'file' = subido a SL Store (las apps enlazadas a GitHub van por otra ruta).
      if (a.source !== 'file' || !a.name || !a.url) continue;
      const m = PATRON_APK.exec(a.name);
      if (!m) continue;
      if (!mejor || compararVersiones(m[1], mejor.version) > 0) {
        mejor = {
          version: m[1],
          nombre: a.name,
          url: new URL(a.url, STORE_URL).toString(),
          tamano: a.sizeBytes ?? 0,
        };
      }
    }
    return mejor;
  }

  private async descargar(v: VersionTienda): Promise<void> {
    this.estado.set('descargando');
    this.progreso.set(0);
    this.log.info(`⬇ actualización ${v.version} (${(v.tamano / 1_048_576).toFixed(1)} MB)`);
    const r = await Actualizador.descargar({ url: v.url, nombre: v.nombre, tamano: v.tamano });
    this.ruta = r.ruta;
    this.progreso.set(100);
    this.log.ok(`✓ actualización ${v.version} descargada`);
  }

  private alResultado(codigo: number, mensaje: string | null): void {
    const v = this.disponible()?.version ?? '?';
    switch (codigo) {
      case INSTALACION.PENDIENTE_USUARIO:
        this.log.info(`⤓ ${v}: esperando que alguien confirme en el diálogo de Android`);
        return; // sigue 'instalando' hasta que respondan
      case INSTALACION.OK:
        this.log.ok(`✓ ${v} instalada`); // rara vez llega: Android reinicia la app antes
        return;
      case INSTALACION.CANCELADA:
        this.noPreguntarHasta = Date.now() + REINTENTO_MS;
        this.estado.set('lista');
        this.log.warn(`⚠ actualización ${v} cancelada: se vuelve a ofrecer en 2 h`);
        return;
      case INSTALACION.CONFLICTO:
      case INSTALACION.INVALIDA:
      case INSTALACION.INCOMPATIBLE: {
        // Reintentar no sirve (otra firma / APK dañado): se marca y se espera otra versión.
        try { localStorage.setItem(KEY_RECHAZADA, v); } catch { /* sin storage */ }
        this.ruta = null;
        void Actualizador.limpiar();
        const motivo =
          codigo === INSTALACION.CONFLICTO
            ? 'está firmado con otra llave que la app instalada (hay que desinstalar e instalar a mano)'
            : 'Android dice que el APK no es válido para este equipo';
        this.fallo('instalar', new Error(`La ${v} no se puede instalar: ${motivo}. ${mensaje ?? ''}`.trim()));
        return;
      }
      default:
        this.noPreguntarHasta = Date.now() + REINTENTO_MS;
        this.fallo('instalar', new Error(mensaje || `PackageInstaller respondió ${codigo}`));
    }
  }

  /** No se instala a mitad de un enrolamiento ni mientras el equipo se está usando. */
  private ocupado(): boolean {
    if (this.router.url.startsWith('/enrolar')) return true;
    return Date.now() - this.ultimaActividad < QUIETO_MS;
  }

  private rechazada(): string | null {
    try { return localStorage.getItem(KEY_RECHAZADA); } catch { return null; }
  }

  private fallo(paso: string, err: unknown): void {
    const msg = this.mensaje(err);
    this.error.set(msg);
    this.estado.set('error');
    this.log.error(`✕ actualización (${paso}): ${msg}`);
  }

  private mensaje(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }
}
