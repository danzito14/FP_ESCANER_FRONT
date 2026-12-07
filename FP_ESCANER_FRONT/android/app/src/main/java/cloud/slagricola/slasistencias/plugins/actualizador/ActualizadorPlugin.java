package cloud.slagricola.slasistencias.plugins.actualizador;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Logger;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Auto-actualización del APK desde SL Store (slstore.slagricola.cloud).
 *
 * El JS (ActualizacionService) decide QUÉ versión bajar —lee /api/apks— y CUÁNDO
 * instalarla. Aquí solo se hace lo que el WebView no puede:
 *
 *  - descargar(): baja el .apk a disco, reanudando con Range si la señal lo cortó.
 *    Corre en un hilo PROPIO: el de Capacitor (bridge.execute) es uno solo para todos
 *    los plugins, y una descarga de 60 MB con mala señal congelaría al FaceEngine y con
 *    él al escáner. Tampoco pasa por el puente JS: 60 MB en base64 dentro del WebView
 *    revientan la memoria de la Tab A.
 *  - instalar(): sesión de PackageInstaller. En Android 12+ la app se actualiza a sí
 *    misma SIN preguntar; en Android 11 o menos sale el diálogo del sistema y alguien
 *    tiene que tocar «Actualizar». Android solo acepta el APK si está firmado con la
 *    MISMA llave que el instalado, así que un APK ajeno no puede colarse.
 */
@CapacitorPlugin(name = "Actualizador")
public class ActualizadorPlugin extends Plugin {
    private static final String TAG = "Actualizador";
    private static final String CARPETA = "actualizaciones";

    /** Para que InstalacionReceiver le haga llegar el resultado al JS. */
    private static volatile ActualizadorPlugin instancia;

    private final ExecutorService hilo = Executors.newSingleThreadExecutor();
    private volatile boolean descargando = false;

    @Override
    public void load() {
        instancia = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (instancia == this) instancia = null;
        hilo.shutdownNow();
    }

    /** Versión instalada y permisos que necesita la auto-actualización. */
    @PluginMethod
    public void estado(PluginCall call) {
        Context ctx = getContext();
        PackageManager pm = ctx.getPackageManager();
        JSObject r = new JSObject();
        try {
            PackageInfo pi = pm.getPackageInfo(ctx.getPackageName(), 0);
            r.put("versionName", pi.versionName);
            r.put("versionCode", PackageInfoCompat.getLongVersionCode(pi));
        } catch (PackageManager.NameNotFoundException e) {
            Logger.error(TAG, "sin PackageInfo de la propia app", e);
        }
        r.put("sdk", Build.VERSION.SDK_INT);
        r.put("puedeInstalar", Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? pm.canRequestPackageInstalls() : true);
        r.put("puedeReabrir", Settings.canDrawOverlays(ctx));
        call.resolve(r);
    }

    /** Ajuste «Instalar apps desconocidas» de esta app (una sola vez por equipo). */
    @PluginMethod
    public void abrirPermisoInstalar(PluginCall call) {
        abrirAjuste(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES
            : Settings.ACTION_SECURITY_SETTINGS);
        call.resolve();
    }

    /** Ajuste «Mostrar sobre otras apps»: lo que deja a ReinicioReceiver reabrir la app. */
    @PluginMethod
    public void abrirPermisoReabrir(PluginCall call) {
        abrirAjuste(Settings.ACTION_MANAGE_OVERLAY_PERMISSION);
        call.resolve();
    }

    private void abrirAjuste(String accion) {
        Uri paquete = Uri.parse("package:" + getContext().getPackageName());
        Intent i = new Intent(accion);
        if (!Settings.ACTION_SECURITY_SETTINGS.equals(accion)) i.setData(paquete);
        try {
            getActivity().startActivity(i);
        } catch (ActivityNotFoundException e) {
            // Algunas ROMs no traen la pantalla directa: cae a la ficha de la app.
            getActivity().startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, paquete));
        }
    }

    /**
     * Baja el APK a files/actualizaciones/<nombre>. Si ya estaba completo regresa al
     * momento; si quedó a medias (.part) sigue desde ahí. Emite "progreso".
     */
    @PluginMethod
    public void descargar(final PluginCall call) {
        final String url = call.getString("url");
        final String nombre = call.getString("nombre");
        final long tamano = call.getData().optLong("tamano", -1);
        if (url == null || !url.startsWith("https://")) {
            call.reject("url inválida");
            return;
        }
        if (nombre == null || !nombre.matches("[A-Za-z0-9._-]+\\.apk")) {
            call.reject("nombre inválido");
            return;
        }
        if (descargando) {
            call.reject("ya hay una descarga en curso");
            return;
        }
        descargando = true;
        hilo.execute(() -> {
            try {
                File apk = bajar(url, nombre, tamano);
                JSObject r = new JSObject();
                r.put("ruta", apk.getAbsolutePath());
                r.put("bytes", apk.length());
                call.resolve(r);
            } catch (Exception e) {
                Logger.error(TAG, "descarga falló", e);
                call.reject(String.valueOf(e.getMessage()), e);
            } finally {
                descargando = false;
            }
        });
    }

    private File bajar(String url, String nombre, long tamano) throws IOException {
        File dir = carpeta();
        File destino = new File(dir, nombre);
        File parte = new File(dir, nombre + ".part");

        // Solo se guarda UNA versión: lo de versiones anteriores (60 MB c/u) se borra.
        File[] otros = dir.listFiles();
        if (otros != null) {
            for (File f : otros) {
                if (!f.equals(destino) && !f.equals(parte)) f.delete();
            }
        }
        if (destino.exists()) {
            if (tamano <= 0 || destino.length() == tamano) return destino; // ya estaba completo
            destino.delete();
        }

        long ya = parte.exists() ? parte.length() : 0;
        if (tamano > 0 && ya > tamano) {
            parte.delete();
            ya = 0;
        }

        if (tamano <= 0 || ya < tamano) {
            HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
            c.setConnectTimeout(20_000);
            c.setReadTimeout(60_000);
            // Con señal pobre la descarga se corta: se REANUDA desde lo que ya había.
            if (ya > 0) c.setRequestProperty("Range", "bytes=" + ya + "-");
            try {
                int code = c.getResponseCode();
                if (code == 416) {
                    parte.delete();
                    throw new IOException("HTTP 416: el archivo cambió, se reintenta desde cero");
                }
                boolean anexar = code == HttpURLConnection.HTTP_PARTIAL;
                if (code != HttpURLConnection.HTTP_OK && !anexar) throw new IOException("HTTP " + code);
                if (!anexar) ya = 0; // el server ignoró el Range: empieza de cero

                long largo = c.getContentLengthLong();
                long total = tamano > 0 ? tamano : (largo >= 0 ? ya + largo : -1);
                try (InputStream in = new BufferedInputStream(c.getInputStream());
                     OutputStream out = new FileOutputStream(parte, anexar)) {
                    byte[] buf = new byte[64 * 1024];
                    long recibidos = ya;
                    long ultimoAviso = 0;
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        if (Thread.currentThread().isInterrupted()) throw new IOException("descarga cancelada");
                        out.write(buf, 0, n);
                        recibidos += n;
                        long ahora = SystemClock.elapsedRealtime();
                        if (ahora - ultimoAviso >= 500) {
                            ultimoAviso = ahora;
                            avisarProgreso(recibidos, total);
                        }
                    }
                    avisarProgreso(recibidos, total);
                }
            } finally {
                c.disconnect();
            }
        }

        if (tamano > 0 && parte.length() != tamano) {
            throw new IOException("descarga incompleta: " + parte.length() + " de " + tamano + " bytes");
        }
        if (!parte.renameTo(destino)) throw new IOException("no se pudo guardar el APK");
        return destino;
    }

    private void avisarProgreso(long recibidos, long total) {
        JSObject r = new JSObject();
        r.put("recibidos", recibidos);
        r.put("total", total);
        notifyListeners("progreso", r);
    }

    /**
     * Instala el APK ya descargado. Resuelve al ENTREGARLO a Android; el resultado
     * (pide confirmación / cancelado / error) llega después como evento "instalacion".
     * Si sale bien, Android mata este proceso y ReinicioReceiver vuelve a abrir la app.
     */
    @PluginMethod
    public void instalar(final PluginCall call) {
        final File apk;
        try {
            String ruta = call.getString("ruta");
            apk = ruta == null ? null : new File(ruta).getCanonicalFile();
        } catch (IOException e) {
            call.reject("ruta inválida");
            return;
        }
        // Solo se instala lo que bajó este plugin, no una ruta cualquiera venida del WebView.
        if (apk == null || !apk.isFile() || !esDeLaCarpeta(apk)) {
            call.reject("ruta inválida");
            return;
        }
        hilo.execute(() -> {
            PackageInstaller pi = getContext().getPackageManager().getPackageInstaller();
            int sesion = -1;
            try {
                PackageInstaller.SessionParams p =
                    new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                p.setAppPackageName(getContext().getPackageName());
                p.setSize(apk.length());
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    // La app se actualiza a sí misma → Android 12+ no pregunta (en 14+ además
                    // exige UPDATE_PACKAGES_WITHOUT_USER_ACTION, declarado en el manifest).
                    p.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
                }
                sesion = pi.createSession(p);
                try (PackageInstaller.Session s = pi.openSession(sesion)) {
                    try (InputStream in = new FileInputStream(apk);
                         OutputStream out = s.openWrite("base.apk", 0, apk.length())) {
                        byte[] buf = new byte[64 * 1024];
                        int n;
                        while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
                        s.fsync(out);
                    }
                    s.commit(InstalacionReceiver.callback(getContext(), sesion));
                }
                call.resolve();
            } catch (Exception e) {
                if (sesion != -1) {
                    try {
                        pi.abandonSession(sesion);
                    } catch (Exception ignorada) {
                        // la sesión ya no existe
                    }
                }
                Logger.error(TAG, "instalación falló", e);
                call.reject(String.valueOf(e.getMessage()), e);
            }
        });
    }

    /** Borra los APK descargados (ya instalados o retirados de la tienda). */
    @PluginMethod
    public void limpiar(PluginCall call) {
        if (!descargando) {
            File[] fs = carpeta().listFiles();
            if (fs != null) for (File f : fs) f.delete();
        }
        call.resolve();
    }

    /** Lo llama InstalacionReceiver con el EXTRA_STATUS de PackageInstaller. */
    static void avisarInstalacion(int estado, String mensaje) {
        ActualizadorPlugin p = instancia;
        if (p == null) return;
        JSObject r = new JSObject();
        r.put("estado", estado);
        r.put("mensaje", mensaje);
        p.notifyListeners("instalacion", r);
    }

    private File carpeta() {
        File d = new File(getContext().getFilesDir(), CARPETA);
        if (!d.isDirectory()) d.mkdirs();
        return d;
    }

    private boolean esDeLaCarpeta(File f) {
        try {
            File padre = f.getParentFile();
            return padre != null && padre.getCanonicalFile().equals(carpeta().getCanonicalFile());
        } catch (IOException e) {
            return false;
        }
    }
}
