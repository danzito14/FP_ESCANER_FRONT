package cloud.slagricola.slasistencias.plugins.actualizador;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.provider.Settings;
import androidx.core.app.NotificationCompat;
import cloud.slagricola.slasistencias.MainActivity;

/**
 * Al actualizarse, Android mata la app y NO la vuelve a abrir: el kiosko quedaría
 * cerrado. Este receiver (MY_PACKAGE_REPLACED) la reabre.
 *
 * Android 10+ no deja abrir pantallas desde segundo plano, salvo que la app tenga el
 * permiso «Mostrar sobre otras apps» (se da desde Configuración → Actualizaciones). Sin
 * él, deja una notificación para reabrirla con un toque.
 */
public class ReinicioReceiver extends BroadcastReceiver {
    private static final String CANAL = "actualizaciones";
    private static final int ID_AVISO = 4201;

    @Override
    public void onReceive(Context ctx, Intent intent) {
        if (!Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) return;
        Intent abrir = new Intent(ctx, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

        if (Settings.canDrawOverlays(ctx)) {
            ctx.startActivity(abrir);
            return;
        }

        NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            nm.createNotificationChannel(
                new NotificationChannel(CANAL, "Actualizaciones", NotificationManager.IMPORTANCE_HIGH));
        }
        PendingIntent pi = PendingIntent.getActivity(
            ctx, 0, abrir, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification n = new NotificationCompat.Builder(ctx, CANAL)
            .setSmallIcon(android.R.drawable.stat_sys_download_done)
            .setContentTitle("SL Asistencias se actualizó")
            .setContentText("Toca para volver a abrirla.")
            .setContentIntent(pi)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build();
        nm.notify(ID_AVISO, n);
    }
}
