import {
  Component,
  ElementRef,
  OnDestroy,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { RouterLink } from '@angular/router';
import { FaIconComponent } from '@fortawesome/angular-fontawesome';
import { faVolumeHigh, faVolumeXmark } from '@fortawesome/free-solid-svg-icons';
import {
  Face,
  FaceDetection,
  LandmarkMode,
  PerformanceMode,
  ContourMode,
} from '@capacitor-mlkit/face-detection';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { Geolocation } from '@capacitor/geolocation';
import { CameraPreview } from '@capacitor-community/camera-preview';

import { firstValueFrom } from 'rxjs';

import { CameraService, stripDataUrl, dataUrlToBlob } from '../../service/camera';
import { PlatformService } from '../../service/platform';
import { ScannerService } from '../../service/escaneo';
import { ScannerConfigService } from '../../service/scanner-config';
import { VozService } from '../../service/voz';
import { AuthService } from '../../service/auth';
import { PuertaAccesoService } from '../../service/puerta-acceso';
import { DispositivoService } from '../../service/dispositivo';
import { PuertaAcceso } from '../../core/interfaces/puerta-acceso';
import { Dispositivo } from '../../core/interfaces/dispositivo';
import { MatchService } from '../../core/match.service';
import { FaceEngine } from '../../core/face-engine';
import { DbService } from '../../core/db.service';
import { EventosService } from '../../core/eventos.service';
import { SubidaService } from '../../core/subida.service';
import { LogService } from '../../core/log.service';
import { ConexionService } from '../../core/conexion.service';
import { AccesoParams, AccesoResponse } from '../../core/interfaces/escaneo';
import { ordenarKps } from '../../core/face-kps.util';
import { dentroDeArea } from '../../core/geo.util';
import { VOZ_RECHAZO, vozAprobado } from '../scanner-page/scanner-base';

const UMBRAL = 0.5; // match coseno (= motor.py)
const UMBRAL_LIVENESS = 0.5; // anti-spoof: score_real mínimo
/** Frames SEGUIDOS juzgados "foto/pantalla" para rechazar a la misma presencia. Un frame
 *  suelto puede fallar con una persona real (movimiento, luz); una foto falla siempre. */
const SPOOF_SEGUIDOS_PARA_RECHAZAR = 2;
/** Con el anti-spoof APAGADO, correrlo solo 1 de cada N frames (datos de calibración
 *  sin pagar un decode nativo + una inferencia ONNX por frame). */
const MUESTREO_LIVENESS = 10;
/** Diagnóstico: además de loguear, escribe los tiempos por tick a
 *  /sdcard/Android/data/<pkg>/files/tiempos.csv (legible por adb sin build debuggable)
 *  y mide el heap nativo por etapa (así se localizó la fuga de ML Kit).
 *  APAGADO en producción: escribía dos ficheros y cruzaba el puente nativo en cada tick.
 *  Ponlo en true solo para diagnosticar. */
const MEDIR_A_ARCHIVO = false;
/** Cada cuántos ticks medir el heap nativo por etapa (cada lectura cruza el puente). */
const MUESTREO_MEM = 3;
const COOLDOWN_MS = 8000; // no re-fichar a la misma persona seguido
const COOLDOWN_INTENTO_MS = 8000; // no registrar el mismo intento cada frame
const COOLDOWN_FALLBACK_MS = 6000; // mín. entre llamadas de fallback al servidor
const MAX_POSE = 25; // grados
const TICK_MS = 1200; // ~0.8 fps (ML Kit por archivo es pesado; menos = menos memoria)
/** Lado máx. (px) al que reducimos el frame antes de ML Kit/FaceEngine: menos bitmap nativo. */
const MAX_LADO = 600;
/** Tiempo sin cara para soltar la presencia. Antes era un contador de FRAMES (4), pensado
 *  para ticks de ~700 ms (~2,8 s). Con ticks de ~2 s eso se volvió ¡8,5 s! de recuadro
 *  pegado. Medido en tiempo ya no depende de lo que tarde el pipeline. */
const MS_SALIDA = 1500;
/** Tras manejar una presencia, soltarla igualmente pasado este tiempo aunque la cara siga
 *  ahí: en una FILA la siguiente persona ocupa el mismo sitio y no hay ningún frame sin
 *  cara que dispare el reset. El doble registro ya lo impide el cooldown por id. */
const MS_PRESENCIA_MAX = 2000;
const UMBRAL_DETECCION = 0.75; // calidad mínima de la cara (tamaño+frontal) para escanear (= SCORE_MIN web)

type Estado = 'idle' | 'cargando' | 'detectando' | 'error';

interface Toast {
  id: number;
  exito: boolean;
  titulo: string;
  nombre: string;
  pct: number | null;
  mensaje?: string;
}

/**
 * Escáner OFFLINE con la MISMA UI que el online (`scanner-page`): <video> en caja,
 * botón Iniciar, toasts y pantalla completa. La diferencia es que reconoce EN EL EQUIPO
 * (ML Kit sobre el frame → anti-spoof → embedding buffalo_l → match) y guarda en SQLite.
 */
@Component({
  selector: 'app-escaneo',
  standalone: true,
  imports: [DecimalPipe, RouterLink, FaIconComponent],
  styleUrl: '../scanner-page/scanner-page.scss',
  template: `
    <section class="crud-page scanner">
      <header class="crud-header"><h1>Escáner</h1></header>

      @if (error()) { <div class="alert alert-error">{{ error() }}</div> }

      <div class="scanner-resumen">
        @if (cfg.idPuerta()) {
          <span><strong>Puerta:</strong> {{ puertaNombre() }}</span>
          <span><strong>Registro:</strong> {{ cfg.tipoRegistro() === 'entrada' ? 'Entrada' : 'Salida' }}</span>
          @if (cfg.idDispositivo()) {
            <span><strong>Dispositivo:</strong> {{ dispositivoNombre() }}</span>
          }
          <a routerLink="/configuracion" class="scanner-config-link">Cambiar</a>
        } @else {
          <span>No hay puerta configurada.</span>
          <a routerLink="/configuracion" class="scanner-config-link">Configurar escáner</a>
        }
      </div>

      <div class="scanner-stage">
        <div class="video-wrap" [class.fullscreen]="camaraAbierta()" (click)="mostrarControles()">
          <video #video playsinline muted [style.transform]="esFrontal() ? 'scaleX(-1)' : 'none'"></video>
          <canvas #overlay class="overlay"></canvas>

          @if (toasts().length) {
            <div class="scanner-toasts">
              @for (t of toasts(); track t.id) {
                <div class="scanner-toast" [class.ok]="t.exito" [class.fail]="!t.exito">
                  <div class="toast-head">
                    <strong>{{ t.titulo }}</strong>
                    @if (t.pct != null) { <span class="toast-pct">{{ t.pct }}%</span> }
                  </div>
                  <span class="toast-nombre">{{ t.nombre }}</span>
                  @if (t.mensaje) { <span class="toast-msg">{{ t.mensaje }}</span> }
                </div>
              }
            </div>
          }

          @if (status() === 'idle') {
            <div class="stage-overlay"><p>Presiona <strong>Iniciar</strong> para fichar.</p></div>
          }
          @if (status() === 'cargando') {
            <div class="stage-overlay"><p>Abriendo cámara…</p></div>
          }
          @if (status() === 'detectando') {
            <div class="stage-hint" [class.detectado]="!!ultimo()?.exito">
              <span>{{ ultimo()?.texto
                ?? (calidadPct() > 0 ? ('Acércate… ' + calidadPct() + '% (mín. 75%)') : 'Acerca tu rostro a la cámara') }}</span>
            </div>
          }
        </div>
      </div>

      <div
        class="scanner-actions"
        [class.flotante]="camaraAbierta()"
        [class.oculto]="camaraAbierta() && !controlesVisibles()"
      >
        <button class="btn btn-ghost btn-voz" type="button" (click)="toggleVoz()"
          [title]="voz.activa() ? 'Silenciar voz' : 'Activar voz'">
          <fa-icon [icon]="voz.activa() ? iconVoz : iconMute" />
        </button>

        @switch (status()) {
          @case ('idle') { <button class="btn btn-primary" (click)="iniciar()">Iniciar</button> }
          @case ('error') { <button class="btn btn-primary" (click)="iniciar()">Reintentar</button> }
          @default {
            <button class="btn btn-ghost" (click)="detener()" [disabled]="status() === 'cargando'">Detener</button>
          }
        }
      </div>
    </section>
  `,
})
export class EscaneoComponent implements OnDestroy {
  private readonly camera = inject(CameraService);
  protected readonly cfg = inject(ScannerConfigService);
  protected readonly voz = inject(VozService);
  private readonly auth = inject(AuthService);
  private readonly puertaService = inject(PuertaAccesoService);
  private readonly dispositivoService = inject(DispositivoService);
  private readonly match = inject(MatchService);
  private readonly db = inject(DbService);
  private readonly eventos = inject(EventosService);
  private readonly subida = inject(SubidaService);
  private readonly log = inject(LogService);
  private readonly scanner = inject(ScannerService);
  private readonly conexion = inject(ConexionService);
  private readonly platform = inject(PlatformService);

  readonly iconVoz = faVolumeHigh;
  readonly iconMute = faVolumeXmark;

  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');
  private readonly overlay = viewChild<ElementRef<HTMLCanvasElement>>('overlay');

  readonly status = signal<Estado>('idle');
  readonly error = signal<string | null>(null);
  readonly toasts = signal<Toast[]>([]);
  /** Último resultado (para el hint del centro). */
  readonly ultimo = signal<{ exito: boolean; texto: string } | null>(null);
  /** Calidad de la cara detectada (0-100). Solo escanea al llegar a UMBRAL_DETECCIÓN. */
  readonly calidadPct = signal(0);
  readonly controlesVisibles = signal(true);
  readonly camaraAbierta = computed(
    () => this.status() === 'cargando' || this.status() === 'detectando',
  );
  readonly puertaNombre = signal('');
  readonly dispositivoNombre = signal('');

  private timer?: ReturnType<typeof setInterval>;
  private watchId?: string;
  private controlesTimer?: ReturnType<typeof setTimeout>;
  private procesando = false;
  private manejado = false;       // ya se registró/consultó ESTA presencia → no repite hasta que la cara se vaya
  private spoofSeguidos = 0;      // frames seguidos que el anti-spoof juzgó foto/pantalla (esta presencia)
  private ultimoBox: { color: string; label: string } | null = null; // recuadro a mantener
  private ultimoCentro: { cx: number; cy: number } | null = null;     // centro de la cara manejada
  private sinCaraDesde = 0;       // ms del primer frame sin cara (0 = hay cara) → desbloquea
  private manejadoEn = 0;         // ms en que se manejó la presencia actual
  private frameLiveness = 0;      // contador para muestrear el anti-spoof cuando está apagado
  /** ¿La cámara en uso es la frontal? Decide el espejo del preview y del recuadro. */
  readonly esFrontal = signal(true);
  /** Cronómetro por etapa del tick (diagnóstico de rendimiento en el device). */
  private crono: Record<string, number> = {};
  /** Delta de heap nativo (MB) por etapa, para el diagnóstico de fugas. */
  private memDelta: Record<string, number> = {};
  private frameMem = 0;
  private toastSeq = 0;
  private cooldown = new Map<number, number>();
  private cooldownIntento = new Map<string, number>();
  private cooldownFallback = 0;   // último llamado de fallback al servidor
  private geo: { lon: number; lat: number } | null = null;
  private poligono: string | null = null;
  /** true si se soltó la cámara por pasar la app a segundo plano (para reanudar al volver). */
  private pausadoPorFondo = false;
  /** true en la APK: usa la cámara NATIVA (camera-preview) en vez de getUserMedia web. */
  private readonly usaNativa = this.platform.isNative;
  /** Ancho/alto del frame de la cámara nativa (px), medidos una sola vez (para el recuadro). */
  private frameWNativo = 0;
  private frameHNativo = 0;
  /** Lienzo reutilizable para reducir el frame antes de ML Kit. */
  private lienzoReducir: HTMLCanvasElement | null = null;

  constructor() {
    // Nombres de puerta/dispositivo para el resumen (con :read o scanner:use).
    this.auth
      .listarSiAlguno(['puertas:read', 'scanner:use'], this.puertaService.list())
      .subscribe({ next: (d: PuertaAcceso[]) => this.resolverNombres(d, null), error: () => {} });
    this.auth
      .listarSiAlguno(['dispositivos:read', 'scanner:use'], this.dispositivoService.list())
      .subscribe({ next: (d: Dispositivo[]) => this.resolverNombres(null, d), error: () => {} });

    // Al pasar a segundo plano soltamos la cámara: retenerla en background es lo que
    // más empuja a Android a matar el proceso. Se reanuda al volver al primer plano.
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
    }
  }

  private resolverNombres(puertas: PuertaAcceso[] | null, disps: Dispositivo[] | null): void {
    if (puertas) {
      const p = puertas.find((x) => x.id_puerta === this.cfg.idPuerta());
      this.puertaNombre.set(p?.nombre_puerta ?? (this.cfg.idPuerta() ? `#${this.cfg.idPuerta()}` : ''));
    }
    if (disps) {
      const d = disps.find((x) => x.id_dispositivo === this.cfg.idDispositivo());
      this.dispositivoNombre.set(d?.nombre_dispositivo ?? '');
    }
  }

  async iniciar(): Promise<void> {
    if (!this.cfg.idPuerta()) {
      this.error.set('Configura una puerta en Configuración antes de iniciar.');
      return;
    }
    if (!this.usaNativa && !this.camera.isSupported) {
      this.error.set('La cámara no está disponible en este dispositivo.');
      return;
    }
    this.error.set(null);
    this.toasts.set([]);
    this.ultimo.set(null);
    this.manejado = false;
    this.ultimoBox = null;
    this.ultimoCentro = null;
    this.sinCaraDesde = 0;
    this.status.set('cargando');
    try {
      await this.match.cargar(); // embeddings del roster a RAM
      // Nombre de la puerta + polígono (para dentro_de_area) desde SQLite local.
      const idPuerta = this.cfg.idPuerta();
      if (idPuerta) {
        this.poligono = await this.db.getPoligonoDePuerta(idPuerta);
        const n = await this.db.getPuertaNombre(idPuerta);
        if (n) this.puertaNombre.set(n);
      }
      // Ubicación OBLIGATORIA para fichar: es lo que permite saber DÓNDE se tomó la
      // asistencia y lo que sostiene la geocerca del backend (sin coordenadas esa
      // validación queda indeterminada y no penaliza a nadie). Se exige una primera
      // lectura ANTES de abrir la cámara: si no llega, no se ficha.
      // watchPosition por sí solo NO servía de guardia: su catch únicamente cubre el
      // alta del seguimiento, así que con el permiso denegado se seguía escaneando sin
      // ubicación y el fichaje llegaba al servidor sin coordenadas.
      try {
        const pos = await Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 });
        this.geo = { lon: pos.coords.longitude, lat: pos.coords.latitude };
      } catch {
        this.geo = null;
        throw new Error(
          'Activa la ubicación para registrar asistencia. Revisa que el GPS esté ' +
          'encendido y que le hayas dado permiso de ubicación a la aplicación.',
        );
      }
      // Ya con una lectura válida, seguimiento en vivo (es un dispositivo móvil).
      try {
        this.watchId = await Geolocation.watchPosition(
          { enableHighAccuracy: true, timeout: 10000 },
          (pos) => { if (pos) this.geo = { lon: pos.coords.longitude, lat: pos.coords.latitude }; });
      } catch { /* el seguimiento es opcional: ya hay una lectura inicial válida */ }

      await this.abrirCamara();
      this.status.set('detectando');
      this.mostrarControles();
      this.timer = setInterval(() => this.tick(), TICK_MS);
      this.subida.subirPendientes(); // vacía la cola al abrir; la subida periódica es GLOBAL (App)
    } catch (e: any) {
      this.error.set(e?.message ?? 'No se pudo abrir la cámara.');
      this.status.set('error');
    }
  }

  detener(): void {
    clearInterval(this.timer);
    if (this.watchId) { Geolocation.clearWatch({ id: this.watchId }); this.watchId = undefined; }
    clearTimeout(this.controlesTimer);
    this.controlesVisibles.set(true);
    void this.cerrarCamara();
    this.voz.callar();
    this.manejado = false;
    this.ultimoBox = null;
    this.ultimoCentro = null;
    this.limpiarCanvas();
    this.status.set('idle');
  }

  /**
   * App a segundo plano (o de vuelta): soltamos la cámara y paramos el bucle al
   * ocultarse para que Android no mate el proceso; se reanuda al volver.
   */
  private readonly onVisibility = (): void => {
    if (document.hidden) {
      if (this.status() === 'detectando' && !this.pausadoPorFondo) {
        this.pausadoPorFondo = true;
        clearInterval(this.timer); // para el bucle de captura
        this.voz.callar();
        // Web: soltar getUserMedia. NATIVO: NO tocar CameraPreview aquí — el plugin
        // maneja su propio lifecycle y hacer start/stop tras onSaveInstanceState
        // CRASHEA (IllegalStateException al commitear el fragment al volver de fondo).
        if (!this.usaNativa) void this.cerrarCamara();
      }
    } else if (this.pausadoPorFondo) {
      this.pausadoPorFondo = false;
      if (this.usaNativa) {
        // El plugin reanuda la cámara solo; solo reanudamos el bucle de captura.
        if (this.status() === 'detectando') this.timer = setInterval(() => this.tick(), TICK_MS);
      } else {
        void this.reanudar();
      }
    }
  };

  /** Reabre la cámara y el bucle tras volver del segundo plano. */
  private async reanudar(): Promise<void> {
    if (this.status() !== 'detectando') return;
    try {
      await this.abrirCamara();
      this.timer = setInterval(() => this.tick(), TICK_MS);
    } catch (e: any) {
      this.error.set(e?.message ?? 'No se pudo reabrir la cámara.');
      this.status.set('error');
    }
  }

  /**
   * Abre la cámara: NATIVA (camera-preview, detrás del WebView) en la APK — así el
   * pipeline de video NO vive en el renderer de Chromium y deja de matarlo — o
   * getUserMedia en la web (dev). En nativo pone el fondo transparente para verla.
   */
  private async abrirCamara(): Promise<void> {
    if (this.usaNativa) {
      this.setFondoTransparente(true);
      // CameraPreview NO entiende de `deviceId` (eso es del API web): solo acepta
      // 'front' | 'rear'. Hay que traducir la cámara elegida en Configuración, o el
      // ajuste se ignora y siempre abre la frontal.
      const posicion = await this.posicionNativa();
      this.esFrontal.set(posicion === 'front');
      // Sin width/height → el plugin usa pantalla completa (evita líos de DPI).
      await CameraPreview.start({
        position: posicion,
        toBack: true,
        disableAudio: true,
        lockAndroidOrientation: true,
        storeToFile: false,
      });
    } else {
      this.esFrontal.set(await this.esCamaraFrontal());
      await this.camera.start(this.video()!.nativeElement);
    }
  }

  /** Traduce la cámara elegida en Configuración a la posición que entiende CameraPreview. */
  private async posicionNativa(): Promise<'front' | 'rear'> {
    return (await this.esCamaraFrontal()) ? 'front' : 'rear';
  }

  /**
   * ¿La cámara guardada en Configuración es la frontal? Se resuelve por la etiqueta que
   * da el sistema (no hay estándar: se buscan las palabras clave habituales). Sin cámara
   * elegida o si algo falla, se asume frontal, que es el caso normal del kiosko.
   */
  private async esCamaraFrontal(): Promise<boolean> {
    const id = this.cfg.camaraId();
    if (!id) return true;
    try {
      const camaras = await this.camera.listarCamaras();
      const elegida = camaras.find(c => c.deviceId === id);
      if (!elegida) return true;
      return !/back|rear|trasera|environment/i.test(elegida.label ?? '');
    } catch {
      return true;
    }
  }

  private async cerrarCamara(): Promise<void> {
    if (this.usaNativa) {
      this.setFondoTransparente(false);
      try { await CameraPreview.stop(); } catch { /* ya estaba parada */ }
    } else {
      this.camera.stop();
    }
  }

  /** Un frame como data URL JPEG, de la cámara nativa (captureSample) o del <video> web. */
  private async capturarDataUrl(quality = 0.9): Promise<string> {
    if (this.usaNativa) {
      const s = await CameraPreview.captureSample({ quality: Math.round(quality * 100) });
      return this.reducirDataUrl(`data:image/jpeg;base64,${s.value}`);
    }
    return this.camera.capture(this.video()!.nativeElement, quality);
  }

  /**
   * Reduce el frame a MAX_LADO px (en el renderer, proceso aparte) para achicar el
   * bitmap nativo que decodifica ML Kit/FaceEngine → mucha menos memoria por frame.
   */
  private async reducirDataUrl(dataUrl: string): Promise<string> {
    // Ruta rápida: createImageBitmap decodifica Y escala en una sola pasada nativa, sin
    // materializar el bitmap a resolución completa (que en 800x1280 son ~4 MB por frame).
    // Un ImageBitmap respalda memoria NATIVA que el GC de JS no libera: hay que cerrarlo
    // SIEMPRE. Sin el try/finally, una excepción a mitad dejaba el bitmap colgado
    // (~4 MB por frame) y eso se acumula sin techo.
    let bmp: ImageBitmap | undefined, chico: ImageBitmap | undefined;
    try {
      bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
      const escala = MAX_LADO / Math.max(bmp.width, bmp.height);
      if (escala >= 1) return dataUrl;
      const w = Math.round(bmp.width * escala), h = Math.round(bmp.height * escala);
      chico = await createImageBitmap(bmp, { resizeWidth: w, resizeHeight: h, resizeQuality: 'medium' });
      if (!this.lienzoReducir) this.lienzoReducir = document.createElement('canvas');
      const c = this.lienzoReducir;
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.drawImage(chico, 0, 0);
        return c.toDataURL('image/jpeg', 0.8);
      }
    } catch { /* sin createImageBitmap → ruta clásica de abajo */ }
    finally { bmp?.close(); chico?.close(); }

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const escala = MAX_LADO / Math.max(img.naturalWidth, img.naturalHeight);
        if (escala >= 1) { resolve(dataUrl); return; } // ya es pequeña
        if (!this.lienzoReducir) this.lienzoReducir = document.createElement('canvas');
        const c = this.lienzoReducir;
        c.width = Math.round(img.naturalWidth * escala);
        c.height = Math.round(img.naturalHeight * escala);
        const ctx = c.getContext('2d');
        if (!ctx) { resolve(dataUrl); return; }
        ctx.drawImage(img, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/jpeg', 0.8));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  /** Ancho (px) del frame de la cámara nativa; se mide una sola vez (para calidadCara). */
  private anchoNativo(dataUrl: string): Promise<number> {
    if (this.frameWNativo) return Promise.resolve(this.frameWNativo);
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        this.frameWNativo = img.naturalWidth || 640;
        this.frameHNativo = img.naturalHeight || 480;
        resolve(this.frameWNativo);
      };
      img.onerror = () => resolve(640);
      img.src = dataUrl;
    });
  }

  /**
   * Reusa la clase `camara-activa` de styles.scss (hecha para camera-preview toBack):
   * fondo transparente + oculta header/footer para ver la cámara nativa detrás.
   */
  private setFondoTransparente(on: boolean): void {
    document.body.classList.toggle('camara-activa', on);
  }

  private async tick(): Promise<void> {
    if (this.procesando) return;

    if (!this.usaNativa) {
      const v = this.video()?.nativeElement;
      if (!v || v.readyState < 2) return;
    }
    this.procesando = true;
    let uri: string | undefined;
    const t0 = performance.now(); let t = t0;
    const marca = (etapa: string) => { const n = performance.now(); this.crono[etapa] = n - t; t = n; };
    this.crono = {};
    // Delta de heap NATIVO por etapa: revela cuál llamada no devuelve la memoria.
    // Solo 1 de cada N ticks, porque cada lectura cruza el puente nativo.
    const midiendoMem = MEDIR_A_ARCHIVO && (this.frameMem++ % MUESTREO_MEM === 0);
    let memPrev = 0;
    const memMarca = async (etapa: string) => {
      if (!midiendoMem) return;
      try {
        const { asignada } = await FaceEngine.memoriaNativa();
        if (memPrev) this.memDelta[etapa] = (asignada - memPrev) / 1048576;
        memPrev = asignada;
      } catch { /* diagnóstico */ }
    };
    if (midiendoMem) { this.memDelta = {}; await memMarca('inicio'); }
    try {
      // Frame (cámara nativa o <video>) → archivo (ML Kit y FaceEngine usan archivo).
      const dataUrl = await this.capturarDataUrl(0.9);
      marca('captura'); await memMarca('captura');
      const w = await Filesystem.writeFile({
        path: `scan_${Date.now()}.jpg`, data: stripDataUrl(dataUrl), directory: Directory.Cache });
      uri = w.uri;
      marca('escritura'); await memMarca('escritura');
      const frameW = this.usaNativa
        ? await this.anchoNativo(dataUrl)
        : (this.video()!.nativeElement.videoWidth || 640);

      // Fast en vez de Accurate y minFaceSize alto: en un kiosko la cara ocupa ~0.4 del
      // frame, así que buscar caras diminutas es trabajo tirado (ML Kit barre menos escalas).
      // OJO: si el `sim` del diagnóstico baja, el culpable es Fast → volver a Accurate.
      const { faces } = await FaceDetection.processImage({
        path: uri, performanceMode: PerformanceMode.Fast,
        landmarkMode: LandmarkMode.All, contourMode: ContourMode.None, minFaceSize: 0.3 });
      marca('mlkit'); await memMarca('mlkit');

      // Sin cara (o varias): si se fue de verdad (2 frames), desbloquea para el siguiente.
      if (faces.length !== 1) {
        this.calidadPct.set(0);
        this.spoofSeguidos = 0;
        if (!this.sinCaraDesde) this.sinCaraDesde = Date.now();
        else if (Date.now() - this.sinCaraDesde >= MS_SALIDA) this.reset();
        return;
      }
      this.sinCaraDesde = 0;
      const f = faces[0];
      const b = { left: f.bounds.left, top: f.bounds.top, right: f.bounds.right, bottom: f.bounds.bottom };

      const cx = (b.left + b.right) / 2, cy = (b.top + b.bottom) / 2;
      // ¿La cara se movió MUCHO desde la que manejamos? = otra persona → nueva presencia.
      if (this.ultimoCentro &&
          Math.hypot(cx - this.ultimoCentro.cx, cy - this.ultimoCentro.cy) > (b.right - b.left) * 0.6) {
        this.reset();
      }
      this.ultimoCentro = { cx, cy };

      // Ya se manejó ESTA presencia (fichó local o consultó al server) → mantiene el recuadro y
      // NO vuelve a registrar/consultar hasta que la cara se vaya o cambie de persona.
      if (this.manejado) {
        // Salvavidas para la FILA: pasado MS_PRESENCIA_MAX se suelta aunque siga habiendo
        // cara, para poder evaluar a quien venga detrás sin esperar un hueco sin rostros.
        if (Date.now() - this.manejadoEn >= MS_PRESENCIA_MAX) {
          this.reset();
        } else {
          if (this.ultimoBox) this.dibujarBox(b,this.ultimoBox.color, this.ultimoBox.label);
          return;
        }
      }

      // Pose no frontal / sin landmarks → recuadro neutro, aún no reconoce.
      if (Math.abs(f.headEulerAngleY ?? 0) > MAX_POSE || Math.abs(f.headEulerAngleX ?? 0) > MAX_POSE) {
        this.calidadPct.set(0);
        this.dibujarBox(b,'#ffffff'); return;
      }
      const kps = ordenarKps(f.landmarks);
      if (!kps) { this.calidadPct.set(0); this.dibujarBox(b,'#ffffff'); return; }

      // Calidad (proxy de "detección"): NO escanea hasta el 75% (= SCORE_MIN del scanner web).
      const calidad = this.calidadCara(f, frameW);
      this.calidadPct.set(Math.round(calidad * 100));
      if (calidad < UMBRAL_DETECCION) {
        this.dibujarBox(b,'#ffffff', `${Math.round(calidad * 100)}%`);
        return;
      }
      this.dibujarBox(b,'#facc15'); // amarillo: analizando (calidad ok)

      // Anti-spoof: con el toggle ON corre en TODOS los frames (es la puerta que bloquea).
      // Con el toggle OFF su resultado solo se loguea para calibrar, y pagarlo en cada frame
      // cuesta un decode nativo + una inferencia ONNX que se tiran → se muestrea 1 de cada N.
      const bloqueaLiveness = this.cfg.livenessOffline();
      let live: { esReal: boolean; scoreReal: number } | undefined;
      if (bloqueaLiveness || this.frameLiveness++ % MUESTREO_LIVENESS === 0) {
        const bbox = [b.left, b.top, b.right, b.bottom];
        try { live = await FaceEngine.checkLiveness({ path: uri, bbox }); }
        catch (e: any) { this.log.warn(`liveness err: ${e?.message ?? e}`); }
        if (live) this.log.info(`liveness real=${live.esReal} score=${live.scoreReal.toFixed(2)}`);
        marca('liveness'); await memMarca('liveness');
      }
      const pareceFalso = !!live && (!live.esReal || live.scoreReal < UMBRAL_LIVENESS);
      this.spoofSeguidos = pareceFalso ? this.spoofSeguidos + 1 : 0;
      if (bloqueaLiveness && pareceFalso && this.spoofSeguidos < SPOOF_SEGUIDOS_PARA_RECHAZAR) {
        // Primer frame dudoso: NO se rechaza ni se reconoce con él; se vuelve a mirar en el
        // siguiente tick (una persona real casi siempre pasa al segundo intento).
        this.dibujarBox(b, '#facc15', 'Verificando…');
        return;
      }
      if (bloqueaLiveness && pareceFalso) {
        if (!this.enCooldownIntento('spoofing')) {
          this.cooldownIntento.set('spoofing', Date.now());
          await this.eventos.registrarIntento({ tipo: 'spoofing', sim: null,
            lat: this.geo?.lat ?? null, lon: this.geo?.lon ?? null });
          this.subida.subirPendientes();
        }
        this.resultado(false, 'Prueba de vida', '—', null, 'Posible foto/pantalla');
        this.marcar(b,'#dc2626', 'Prueba de vida');
        return;
      }

      const { embedding } = await FaceEngine.extractEmbedding({ path: uri, kps });
      marca('embedding'); await memMarca('embedding');
      const r = this.match.buscar(Float32Array.from(embedding));
      marca('match');
      const total = performance.now() - t0;
      const desglose = Object.entries(this.crono).map(([k, v]) => `${k} ${v.toFixed(0)}`).join(' | ');
      this.log.info(`⏱ ${desglose} | TOTAL ${total.toFixed(0)}ms`);
      if (Object.keys(this.memDelta).length) {
        const mem = Object.entries(this.memDelta).map(([k, v]) => `${k} ${v >= 0 ? '+' : ''}${v.toFixed(1)}`).join(' | ');
        this.log.info(`🧠 nativo MB: ${mem}`);
        void this.memAArchivo();
      }
      if (MEDIR_A_ARCHIVO) void this.medirAArchivo(total, r?.sim ?? null);
      // Diagnóstico: mejor candidato local y su coseno (aunque no llegue al umbral).
      this.log.info(`local: ${r ? `${r.nombre} ${r.apellido} sim=${r.sim.toFixed(3)}` : 'sin base'} (umbral ${UMBRAL})`);
      this.log.info(`🔎 ${this.match.diagnostico(Float32Array.from(embedding))}`);

      if (r && r.sim >= UMBRAL) {
        const nombre = `${r.nombre} ${r.apellido}`;
        const pct = Math.round(r.sim * 100);
        if (!this.enCooldown(r.id)) {         // 1ª vez (o si volvió tras >8s) → registra + avisa
          this.cooldown.set(r.id, Date.now());
          const dentro = this.geo ? dentroDeArea(this.geo.lon, this.geo.lat, this.poligono) : false;
          await this.eventos.registrarAsistencia({ id_trabajador: r.id, sim: r.sim, dentro,
            lat: this.geo?.lat ?? null, lon: this.geo?.lon ?? null });
          this.subida.subirPendientes();
          this.resultado(true, 'Fichaje registrado', nombre, pct, undefined, vozAprobado(r.nombre, r.apellido));
        } else {
          this.ultimo.set({ exito: true, texto: `✓ ${nombre} · ${pct}%` }); // volvió pronto: sin doble registro
        }
        this.marcar(b,'#16a34a', `${nombre} · ${pct}%`);
      } else {
        // Local no lo reconoció.
        const hayNet = this.conexion.hayInternet();
        if (hayNet && Date.now() - this.cooldownFallback > COOLDOWN_FALLBACK_MS) {
          // UNA consulta al SERVIDOR por presencia (multi-frame + liveness activo). El server REGISTRA.
          this.cooldownFallback = Date.now();
          const online = await this.buscarEnServidor(dataUrl);
          if (online) {
            // El servidor YA registró (asistencia o intento) → el APK SOLO muestra (sin doble registro).
            if (online.acceso && online.trabajador) {
              const nombre = `${online.trabajador.nombre} ${online.trabajador.apellido}`;
              const pct = online.confianza != null ? Math.round(online.confianza * 100) : null;
              this.resultado(true, 'Fichaje (servidor)', nombre, pct, undefined,
                vozAprobado(online.trabajador.nombre, online.trabajador.apellido));
              this.marcar(b,'#16a34a', pct != null ? `${nombre} · ${pct}%` : nombre);
            } else {
              this.resultado(false, 'No reconocido', '—', null, online.mensaje ?? 'No reconocido');
              this.marcar(b,'#dc2626', 'No reconocido');
            }
            return;
          }
          // El server no respondió (error de red) → cae abajo.
        }

        if (hayNet) {
          // Con internet pero aún no se pudo consultar (dentro del cooldown/error) → espera:
          // NO marca ni registra local (para no chocar con lo que el server ya maneja).
          this.dibujarBox(b,'#facc15', 'Verificando…');
        } else {
          // OFFLINE → intento local 'desconocido' (una vez por presencia; queda "manejado").
          await this.eventos.registrarIntento({ tipo: 'desconocido', sim: r?.sim ?? null,
            lat: this.geo?.lat ?? null, lon: this.geo?.lon ?? null });
          this.subida.subirPendientes();
          this.resultado(false, 'No reconocido', '—', null, 'Rostro no reconocido');
          this.marcar(b,'#dc2626', 'No reconocido');
        }
      }
    } catch { /* frame malo, sigue */ }
    finally {
      if (uri) Filesystem.deleteFile({ path: uri.split('/').pop()!, directory: Directory.Cache }).catch(() => {});
      this.procesando = false;
    }
  }

  /** Dibuja el recuadro de la cara sobre el <video> (espejado, el video va con scaleX(-1)). */
  private dibujarBox(
    b: { left: number; top: number; right: number; bottom: number },
    color: string, label?: string,
  ): void {
    const canvas = this.overlay()?.nativeElement;
    if (!canvas) return;
    // Lienzo lógico: en nativo, dimensiones del frame de captureSample (ya medidas);
    // en web, las del <video>. El CSS lo escala con object-fit:cover igual que el
    // preview, así el recuadro cae sobre la cara. Se espeja por código (mx) para la
    // vista selfie.
    let cw: number, ch: number;
    if (this.usaNativa) {
      if (!this.frameWNativo || !this.frameHNativo) return;
      cw = this.frameWNativo; ch = this.frameHNativo;
    } else {
      const v = this.video()?.nativeElement;
      if (!v) return;
      cw = v.videoWidth; ch = v.videoHeight;
    }
    if (canvas.width !== cw) canvas.width = cw;
    if (canvas.height !== ch) canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const w = b.right - b.left, h = b.bottom - b.top;
    // Espejo SOLO con la frontal: con la trasera el preview no se espeja, y espejar
    // el recuadro lo dejaría en el lado contrario de la cara.
    const mx = this.esFrontal() ? canvas.width - b.left - w : b.left;
    ctx.lineWidth = 4;
    ctx.strokeStyle = color;
    ctx.strokeRect(mx, b.top, w, h);
    if (label) {
      ctx.font = 'bold 26px Inter, system-ui, sans-serif';
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = color;
      ctx.fillRect(mx, Math.max(0, b.top - 34), tw + 16, 32);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, mx + 8, Math.max(24, b.top - 10));
    }
  }

  private limpiarCanvas(): void {
    const canvas = this.overlay()?.nativeElement;
    const ctx = canvas?.getContext('2d');
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  /**
   * Fallback ONLINE: manda VARIOS frames al servidor (mismo endpoint que el scanner web).
   * Reusa el frame ya capturado + 3 más con micro-pausa → hay movimiento entre frames, lo que
   * habilita el liveness ACTIVO del servidor (además del anti-spoof) y ataja el replay de video.
   * El servidor reconoce (global+super) y REGISTRA el evento; el APK solo muestra la respuesta.
   */
  private async buscarEnServidor(primerDataUrl: string): Promise<AccesoResponse | null> {
    try {
      const blobs: Blob[] = [dataUrlToBlob(primerDataUrl)];
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => setTimeout(r, 150));       // micro-pausa → movimiento entre frames
        blobs.push(dataUrlToBlob(await this.capturarDataUrl(0.9)));
      }
      const params: AccesoParams = {
        id_puerta: this.cfg.idPuerta(),
        tipo_registro: this.cfg.tipoRegistro(),
        id_dispositivo: this.cfg.idDispositivo() || undefined,
        latitud: this.geo?.lat,
        longitud: this.geo?.lon,
      };
      this.log.net(`→ POST scanner/acceso/liveness (fallback, ${blobs.length} fotos)`);
      const res = await firstValueFrom(this.scanner.acceso(params, blobs));
      this.log.ok(`← acceso=${res.acceso} ${res.trabajador ? res.trabajador.nombre : ''}`);
      return res;
    } catch (e: any) {
      this.log.warn(`fallback servidor falló: ${e?.message ?? e}`);
      return null;
    }
  }

  /** Marca ESTA presencia como manejada: mantiene el recuadro y no re-registra/consulta hasta que se vaya. */
  private marcar(
    b: { left: number; top: number; right: number; bottom: number },
    color: string, label: string,
  ): void {
    this.manejado = true;
    this.manejadoEn = Date.now();
    this.ultimoBox = { color, label };
    this.ultimoCentro = { cx: (b.left + b.right) / 2, cy: (b.top + b.bottom) / 2 };
    this.dibujarBox(b, color, label);
  }

  /** Suelta la presencia (la cara se fue o cambió de persona): listo para la siguiente. */
  private reset(): void {
    this.spoofSeguidos = 0;
    if (!this.manejado && !this.ultimo() && !this.ultimoBox) return;
    this.manejado = false;
    this.ultimoBox = null;
    this.ultimoCentro = null;
    this.ultimo.set(null);
    this.calidadPct.set(0);
    this.limpiarCanvas();
  }

  /**
   * "Calidad" de la cara (0-1) como proxy del score de detección (ML Kit no lo da):
   * combina tamaño (qué tan cerca/grande) y qué tan frontal está. Escala fácil de calibrar.
   */
  /** Escribe una fila CSV con el delta de heap nativo por etapa. */
  private async memAArchivo(): Promise<void> {
    try {
      const m = this.memDelta;
      const fila = [new Date().toISOString(),
        (m['captura'] ?? 0).toFixed(2), (m['escritura'] ?? 0).toFixed(2),
        (m['mlkit'] ?? 0).toFixed(2), (m['liveness'] ?? 0).toFixed(2),
        (m['embedding'] ?? 0).toFixed(2),
      ].join(',') + String.fromCharCode(10);
      await Filesystem.appendFile({ path: 'memoria.csv', data: fila,
        directory: Directory.External, encoding: Encoding.UTF8 });
    } catch { /* diagnóstico */ }
  }

  /** Escribe una fila CSV con los tiempos del tick al almacenamiento externo de la app. */
  private async medirAArchivo(total: number, sim: number | null): Promise<void> {
    try {
      const c = this.crono;
      const fila = [
        new Date().toISOString(),
        (c['captura'] ?? 0).toFixed(0), (c['escritura'] ?? 0).toFixed(0),
        (c['mlkit'] ?? 0).toFixed(0), (c['liveness'] ?? 0).toFixed(0),
        (c['embedding'] ?? 0).toFixed(0), (c['match'] ?? 0).toFixed(0),
        total.toFixed(0), sim === null ? '' : sim.toFixed(3),
      ].join(',') + String.fromCharCode(10);
      await Filesystem.appendFile({ path: 'tiempos.csv', data: fila,
        directory: Directory.External, encoding: Encoding.UTF8 });
    } catch { /* diagnóstico: nunca debe romper el escaneo */ }
  }

  private calidadCara(f: Face, frameW: number): number {
    const w = f.bounds.right - f.bounds.left;
    const tamano = Math.min(1, w / (frameW * 0.25)); // 1 si la cara ≥25% del ancho del frame
    const yaw = Math.abs(f.headEulerAngleY ?? 0), pitch = Math.abs(f.headEulerAngleX ?? 0);
    const frontal = Math.max(0, 1 - (yaw + pitch) / 45); // 1 frontal, 0 a ~45° combinados
    return tamano * 0.5 + frontal * 0.5;
  }

  /**
   * Empuja un toast + hint + voz (como el online). `nombreVoz` permite anunciar solo
   * primer nombre y primer apellido cuando `nombre` viene completo.
   */
  private resultado(
    exito: boolean,
    titulo: string,
    nombre: string,
    pct: number | null,
    mensaje?: string,
    nombreVoz?: string,
  ): void {
    const id = ++this.toastSeq;
    this.toasts.update((arr) => [{ id, exito, titulo, nombre, pct, mensaje }, ...arr].slice(0, 4));
    setTimeout(() => this.toasts.update((arr) => arr.filter((x) => x.id !== id)), 5000);
    this.ultimo.set({ exito, texto: exito ? `✓ ${nombre}` : `${titulo}: ${mensaje ?? nombre}` });
    // Igual que el escáner de nube: al aceptar solo el nombre; al rechazar, ni el motivo.
    this.voz.decir(exito ? (nombreVoz ?? nombre) : VOZ_RECHAZO);
  }

  toggleVoz(): void {
    const activa = !this.voz.activa();
    this.voz.activa.set(activa);
    if (!activa) this.voz.callar();
  }

  mostrarControles(): void {
    this.controlesVisibles.set(true);
    clearTimeout(this.controlesTimer);
    if (this.camaraAbierta()) {
      this.controlesTimer = setTimeout(() => this.controlesVisibles.set(false), 3500);
    }
  }

  private enCooldown(id: number): boolean {
    const t = this.cooldown.get(id);
    return t !== undefined && Date.now() - t < COOLDOWN_MS;
  }
  private enCooldownIntento(tipo: 'spoofing' | 'desconocido'): boolean {
    const t = this.cooldownIntento.get(tipo);
    return t !== undefined && Date.now() - t < COOLDOWN_INTENTO_MS;
  }

  ngOnDestroy(): void {
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
    this.detener();
  }
}
