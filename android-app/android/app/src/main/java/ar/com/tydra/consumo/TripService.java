package ar.com.tydra.consumo;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.os.Build;
import android.os.IBinder;
import android.os.Looper;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import com.google.android.gms.location.FusedLocationProviderClient;
import com.google.android.gms.location.LocationCallback;
import com.google.android.gms.location.LocationRequest;
import com.google.android.gms.location.LocationResult;
import com.google.android.gms.location.LocationServices;
import com.google.android.gms.location.Priority;

/** Servicio en primer plano que graba el GPS durante un viaje, aunque la app esté cerrada o la pantalla apagada. */
public class TripService extends Service {
    static final String ACTION_START = "ar.com.tydra.consumo.START";
    static final String ACTION_STOP = "ar.com.tydra.consumo.STOP";
    static final String ACTION_BT_OFF = "ar.com.tydra.consumo.BT_OFF";
    static final long END_BT_OFF = 60_000L;              // se desconectó el Bluetooth del auto: termina tras 1 min detenido
    static final String CHANNEL = "viajes";
    static final int NOTIF_ID = 41;
    static final float STOP_SPEED = 2f;                 // m/s
    static final float SLOW_AVG = 2.8f;                 // m/s promedio (~10 km/h): por debajo, no va en auto
    static final long END_AFTER_STOP = 4 * 60_000L;     // viaje automático: termina tras 4 min detenido
    static final long END_MANUAL = 20 * 60_000L;        // viaje manual: termina solo si queda 20 min detenido
    static final long NO_MOVE_START = 6 * 60_000L;      // detección equivocada: si no se mueve en 6 min, se descarta

    private FusedLocationProviderClient fused;
    private LocationCallback cb;
    private long stoppedSince = 0, startedAt = 0, lastNotif = 0;
    private boolean moved = false, btOff = false;
    private Location prev;
    private final java.util.ArrayDeque<float[]> recent = new java.util.ArrayDeque<>(); // [t (s), v] de los últimos 45 s
    private final android.os.Handler watchdog = new android.os.Handler(Looper.getMainLooper());
    // Si el GPS deja de mandar lecturas (bajo techo), el viaje automático se cierra igual
    private final Runnable check = new Runnable() { @Override public void run() {
        long last = TripStore.prefs(TripService.this).getLong("lastT", 0);
        boolean manual = TripStore.prefs(TripService.this).getBoolean("manual", true);
        long ref = last > 0 ? last : startedAt;
        if (TripStore.isRecording(TripService.this) && System.currentTimeMillis() - ref > (manual ? END_MANUAL : END_AFTER_STOP)) { finishAndStop(); return; }
        watchdog.postDelayed(this, 60_000);
    } };

    static void start(Context c, boolean manual, long depT, double depLat, double depLon) {
        Intent i = new Intent(c, TripService.class).setAction(ACTION_START)
            .putExtra("manual", manual).putExtra("depT", depT).putExtra("depLat", depLat).putExtra("depLon", depLon);
        androidx.core.content.ContextCompat.startForegroundService(c, i);
    }
    static void btOff(Context c) {
        Intent i = new Intent(c, TripService.class).setAction(ACTION_BT_OFF);
        androidx.core.content.ContextCompat.startForegroundService(c, i);
    }
    static void stop(Context c) {
        Intent i = new Intent(c, TripService.class).setAction(ACTION_STOP);
        androidx.core.content.ContextCompat.startForegroundService(c, i);
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        // Si Android no deja mostrar el servicio (por ejemplo, arrancado en segundo plano con ahorro de energía), no se cae la app
        try { goForeground(); } catch (Exception e) { stopSelf(); return START_NOT_STICKY; }
        if (ACTION_STOP.equals(action)) { finishAndStop(); return START_NOT_STICKY; }
        if (ACTION_BT_OFF.equals(action)) {
            if (!TripStore.isRecording(this)) { stopSelfNow(); return START_NOT_STICKY; }
            // Se desconectó el Bluetooth del auto: no se corta enseguida (puede ser un corte de un segundo);
            // el viaje termina como siempre, después de unos minutos detenido
            return START_STICKY;
        }
        if (ACTION_START.equals(action)) btOff = false;
        if (ACTION_START.equals(action) && !TripStore.isRecording(this)) {
            TripStore.begin(this, intent.getBooleanExtra("manual", true), intent.getLongExtra("depT", System.currentTimeMillis()),
                intent.getDoubleExtra("depLat", Double.NaN), intent.getDoubleExtra("depLon", Double.NaN));
        }
        if (ACTION_START.equals(action) && !intent.getBooleanExtra("manual", true)) btReminder();
        if (!TripStore.isRecording(this)) { stopSelfNow(); return START_NOT_STICKY; }
        startedAt = startedAt == 0 ? System.currentTimeMillis() : startedAt;
        listen();
        return START_STICKY; // si Android lo cierra, lo vuelve a abrir y sigue el mismo viaje
    }

    // Viaje arrancado por movimiento con el Bluetooth apagado y algún auto vinculado: avisa (una vez por día)
    private void btReminder() {
        try {
            android.content.SharedPreferences p = TripStore.prefs(this);
            if (p.getString("btCars", "{}").length() < 5) return;           // ningún auto vinculado
            if (System.currentTimeMillis() - p.getLong("btRemT", 0) < 20 * 3600_000L) return;
            android.bluetooth.BluetoothManager bm = (android.bluetooth.BluetoothManager) getSystemService(BLUETOOTH_SERVICE);
            android.bluetooth.BluetoothAdapter ad = bm != null ? bm.getAdapter() : null;
            if (ad == null || ad.isEnabled()) return;
            p.edit().putLong("btRemT", System.currentTimeMillis()).apply();
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            String chId = "bt_aviso";
            if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(chId) == null) {
                NotificationChannel ch = new NotificationChannel(chId, "Avisos de Bluetooth", NotificationManager.IMPORTANCE_DEFAULT);
                ch.setDescription("Avisa si el Bluetooth está apagado al empezar un viaje");
                nm.createNotificationChannel(ch);
            }
            PendingIntent open = PendingIntent.getActivity(this, 3,
                new Intent(android.provider.Settings.ACTION_BLUETOOTH_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            nm.notify(NOTIF_ID + 1, new NotificationCompat.Builder(this, chId)
                .setSmallIcon(R.drawable.ic_trip).setColor(0xFF0B6E5A)
                .setContentTitle("Bluetooth apagado")
                .setContentText("Prendelo para que el próximo viaje arranque apenas subís al auto.")
                .setStyle(new NotificationCompat.BigTextStyle().bigText("El viaje se está registrando igual. Prendé el Bluetooth para que el próximo arranque apenas el teléfono se conecte al auto, desde el principio."))
                .setContentIntent(open).setAutoCancel(true).build());
        } catch (Exception ignored) {}
    }

    private void goForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Viajes", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("Aviso mientras se registra un viaje");
            nm.createNotificationChannel(ch);
        }
        int type = Build.VERSION.SDK_INT >= 29 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0;
        ServiceCompat.startForeground(this, NOTIF_ID, build(), type);
    }

    private Notification build() {
        float km = TripStore.prefs(this).getFloat("km", 0f);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, TripService.class).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_trip)
            .setColor(0xFF0B6E5A) // verde del ícono de la app
            .setContentTitle("Registrando viaje")
            .setContentText(String.format(java.util.Locale.getDefault(), "%.1f km · Mi Consumo", km))
            .setOngoing(true).setOnlyAlertOnce(true).setContentIntent(open)
            .addAction(0, "Terminar viaje", stop)
            .setPriority(NotificationCompat.PRIORITY_LOW).build();
    }

    @SuppressWarnings("MissingPermission")
    private void listen() {
        if (cb != null) return;
        fused = LocationServices.getFusedLocationProviderClient(this);
        LocationRequest req = new LocationRequest.Builder(Priority.PRIORITY_HIGH_ACCURACY, 1000).setMinUpdateIntervalMillis(1000).build();
        cb = new LocationCallback() {
            @Override public void onLocationResult(LocationResult r) { for (Location l : r.getLocations()) onLoc(l); }
        };
        watchdog.removeCallbacks(check); watchdog.postDelayed(check, 60_000);
        try { fused.requestLocationUpdates(req, cb, Looper.getMainLooper()); }
        catch (SecurityException e) { finishAndStop(); }
    }

    private void onLoc(Location l) {
        float acc = l.hasAccuracy() ? l.getAccuracy() : 99f;
        float v = l.hasSpeed() ? l.getSpeed() : -1f;
        TripStore.add(this, l.getTime(), l.getLatitude(), l.getLongitude(), v, acc);
        long now = l.getTime();
        // Sin velocidad del GPS: se calcula con la lectura anterior. Lecturas muy imprecisas cuentan como "quieto".
        if (v < 0 && prev != null && now > prev.getTime()) v = prev.distanceTo(l) / ((now - prev.getTime()) / 1000f);
        if (acc > 40) v = 0;
        if (acc <= 40) prev = l;
        boolean manual = TripStore.prefs(this).getBoolean("manual", true);
        // Velocidad promedio de los últimos 45 s: caminar o esperar (aunque el GPS salte) cuenta como detenido
        if (v >= 0) recent.addLast(new float[] { now / 1000f, v });
        while (!recent.isEmpty() && now / 1000f - recent.peekFirst()[0] > 45) recent.removeFirst();
        float sum = 0; for (float[] r : recent) sum += r[1];
        float avg = recent.isEmpty() ? -1 : sum / recent.size();
        if (avg >= 0 && avg < SLOW_AVG) { if (stoppedSince == 0) stoppedSince = now; }
        else if (avg >= SLOW_AVG) { stoppedSince = 0; moved = true; }
        if (stoppedSince > 0 && now - stoppedSince > (manual ? END_MANUAL : END_AFTER_STOP)) { finishAndStop(); return; }
        if (!manual && !moved && System.currentTimeMillis() - startedAt > NO_MOVE_START) { finishAndStop(); return; }
        if (now - lastNotif > 15_000) {
            lastNotif = now;
            ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(NOTIF_ID, build());
        }
    }

    private void finishAndStop() {
        TripStore.finish(this);
        stopSelfNow();
    }
    private void stopSelfNow() {
        watchdog.removeCallbacks(check);
        if (fused != null && cb != null) fused.removeLocationUpdates(cb);
        cb = null;
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() {
        if (fused != null && cb != null) fused.removeLocationUpdates(cb);
        super.onDestroy();
    }
}
