package cloud.slagricola.slasistencias.plugins.actualizador;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentSender;
import android.content.pm.PackageInstaller;
import android.os.Build;
import com.getcapacitor.Logger;

/**
 * Recibe el resultado de la sesión de PackageInstaller que abrió ActualizadorPlugin.
 * Si Android pide confirmación (Android 11 o menos, o falta el permiso de instalar),
 * abre el diálogo del sistema; en cualquier caso le pasa el estado al JS.
 */
public class InstalacionReceiver extends BroadcastReceiver {
    private static final String ACCION = "cloud.slagricola.slasistencias.ACTUALIZACION_RESULTADO";

    /** IntentSender que PackageInstaller dispara con el resultado de la sesión. */
    static IntentSender callback(Context ctx, int sesion) {
        Intent i = new Intent(ctx, InstalacionReceiver.class).setAction(ACCION);
        // MUTABLE: el sistema le agrega los extras con el estado (con IMMUTABLE llegan vacíos).
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
            | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
        return PendingIntent.getBroadcast(ctx, sesion, i, flags).getIntentSender();
    }

    @Override
    @SuppressWarnings("deprecation") // getParcelableExtra(String) para Android < 13
    public void onReceive(Context ctx, Intent intent) {
        if (!ACCION.equals(intent.getAction())) return;
        int estado = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String mensaje = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);

        if (estado == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent confirmar = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                ? intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class)
                : intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if (confirmar != null) {
                confirmar.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                try {
                    ctx.startActivity(confirmar);
                } catch (Exception e) {
                    Logger.error("Actualizador", "no se pudo abrir la confirmación de instalación", e);
                }
            }
        }
        ActualizadorPlugin.avisarInstalacion(estado, mensaje);
    }
}
