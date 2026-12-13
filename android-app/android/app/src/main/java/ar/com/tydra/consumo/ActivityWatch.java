package ar.com.tydra.consumo;

import android.Manifest;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.SystemClock;
import androidx.core.content.ContextCompat;
import com.google.android.gms.location.ActivityRecognition;
import com.google.android.gms.location.ActivityRecognitionResult;
import com.google.android.gms.location.ActivityTransition;
import com.google.android.gms.location.ActivityTransitionEvent;
import com.google.android.gms.location.ActivityTransitionRequest;
import com.google.android.gms.location.ActivityTransitionResult;
import com.google.android.gms.location.DetectedActivity;
import com.google.android.gms.location.LocationServices;
import java.util.ArrayList;
import java.util.List;

/** Detección de actividad de Android (bajo consumo): sabe cuándo quedás quieto y cuándo vas en auto. */
public class ActivityWatch extends BroadcastReceiver {
    static final long DEP_MAX_GAP = 20 * 60_000L;   // la salida se busca hasta 20 min antes de detectar el auto
    static final long LOC_MAX_AGE = 12 * 3600_000L;

    static PendingIntent pending(Context c) {
        Intent i = new Intent(c, ActivityWatch.class).setAction("ar.com.tydra.consumo.ACTIVITY");
        int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
        return PendingIntent.getBroadcast(c, 7, i, fl);
    }

    // Segunda vía, más rápida: lecturas de actividad cada ~15 s (las "transiciones" de Android tardan 2-5 min en confirmar que vas en auto)
    static final long FAST_MS = 15_000L;
    static final int FAST_CONF = 70;
    static PendingIntent pendingFast(Context c) {
        Intent i = new Intent(c, ActivityWatch.class).setAction("ar.com.tydra.consumo.ACTIVITY_FAST");
        int fl = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
        return PendingIntent.getBroadcast(c, 8, i, fl);
    }

    static boolean allowed(Context c) {
        return Build.VERSION.SDK_INT < 29 || ContextCompat.checkSelfPermission(c, Manifest.permission.ACTIVITY_RECOGNITION) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressWarnings("MissingPermission")
    static void register(Context c) {
        if (!allowed(c)) return;
        List<ActivityTransition> t = new ArrayList<>();
        for (int type : new int[] { DetectedActivity.STILL, DetectedActivity.IN_VEHICLE }) {
            t.add(new ActivityTransition.Builder().setActivityType(type).setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_ENTER).build());
            t.add(new ActivityTransition.Builder().setActivityType(type).setActivityTransition(ActivityTransition.ACTIVITY_TRANSITION_EXIT).build());
        }
        try { ActivityRecognition.getClient(c).requestActivityTransitionUpdates(new ActivityTransitionRequest(t), pending(c)); }
        catch (SecurityException ignored) {}
        try { ActivityRecognition.getClient(c).requestActivityUpdates(FAST_MS, pendingFast(c)); }
        catch (SecurityException ignored) {}
    }

    @SuppressWarnings("MissingPermission")
    static void unregister(Context c) {
        if (!allowed(c)) return;
        try { ActivityRecognition.getClient(c).removeActivityTransitionUpdates(pending(c)); } catch (SecurityException ignored) {}
        try { ActivityRecognition.getClient(c).removeActivityUpdates(pendingFast(c)); } catch (SecurityException ignored) {}
    }

    static boolean charging(Context c) {
        Intent b = c.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
        int st = b != null ? b.getIntExtra(BatteryManager.EXTRA_STATUS, -1) : -1;
        return st == BatteryManager.BATTERY_STATUS_CHARGING || st == BatteryManager.BATTERY_STATUS_FULL;
    }

    @SuppressWarnings("MissingPermission")
    @Override public void onReceive(Context c, Intent intent) {
        if (ActivityRecognitionResult.hasResult(intent)) { // lectura rápida
            ActivityRecognitionResult r = ActivityRecognitionResult.extractResult(intent);
            if (r == null) return;
            DetectedActivity a = r.getMostProbableActivity();
            SharedPreferences p = TripStore.prefs(c);
            if (a.getType() == DetectedActivity.STILL && a.getConfidence() >= FAST_CONF) {
                p.edit().putLong("lastStillT", r.getTime()).apply();
            } else if (a.getType() != DetectedActivity.STILL && p.getLong("lastStillT", 0) > p.getLong("stillExitT", 0)) {
                p.edit().putLong("stillExitT", p.getLong("lastStillT", 0)).apply(); // último momento visto quieto
            }
            // recién terminado un viaje (p. ej. parado en la estación con el teléfono todavía "en auto"): esperar 3 min
            boolean cooling = System.currentTimeMillis() - p.getLong("endT", 0) < 3 * 60_000L;
            if (a.getType() == DetectedActivity.IN_VEHICLE && a.getConfidence() >= FAST_CONF && !cooling) startFrom(c, r.getTime());
            return;
        }
        if (!ActivityTransitionResult.hasResult(intent)) return;
        ActivityTransitionResult res = ActivityTransitionResult.extractResult(intent);
        if (res == null) return;
        SharedPreferences p = TripStore.prefs(c);
        for (ActivityTransitionEvent ev : res.getTransitionEvents()) {
            long t = System.currentTimeMillis() - (SystemClock.elapsedRealtimeNanos() - ev.getElapsedRealTimeNanos()) / 1_000_000L;
            int type = ev.getActivityType(), tr = ev.getTransitionType();
            if (type == DetectedActivity.STILL && tr == ActivityTransition.ACTIVITY_TRANSITION_ENTER) {
                p.edit().putLong("stillT", t).apply();
                // Dónde quedaste quieto: ubicación aproximada de bajo consumo (la última conocida), será el punto de partida
                final PendingResult pr = goAsync();
                try {
                    LocationServices.getFusedLocationProviderClient(c).getLastLocation().addOnCompleteListener(task -> {
                        try {
                            if (task.isSuccessful() && task.getResult() != null) {
                                p.edit().putString("stillLat", Double.toString(task.getResult().getLatitude()))
                                    .putString("stillLon", Double.toString(task.getResult().getLongitude()))
                                    .putLong("stillLocT", System.currentTimeMillis()).apply();
                            }
                        } finally { pr.finish(); }
                    });
                } catch (SecurityException e) { pr.finish(); }
            } else if (type == DetectedActivity.STILL && tr == ActivityTransition.ACTIVITY_TRANSITION_EXIT) {
                p.edit().putLong("stillExitT", t).apply();
            } else if (type == DetectedActivity.IN_VEHICLE && tr == ActivityTransition.ACTIVITY_TRANSITION_ENTER) {
                startFrom(c, t);
            }
        }
    }

    // Arranca la grabación de un viaje detectado (por cualquiera de las dos vías)
    static void startFrom(Context c, long t) {
        SharedPreferences p = TripStore.prefs(c);
        if (!p.getBoolean("auto", false) || TripStore.isRecording(c)) return;
        if (p.getBoolean("chargingOnly", false) && !charging(c)) return;
        long exitT = p.getLong("stillExitT", 0);
        long depT = (exitT > 0 && t - exitT >= 0 && t - exitT < DEP_MAX_GAP) ? exitT : t - 60_000L;
        double lat = Double.NaN, lon = Double.NaN;
        if (System.currentTimeMillis() - p.getLong("stillLocT", 0) < LOC_MAX_AGE && !p.getString("stillLat", "").isEmpty()) {
            lat = Double.parseDouble(p.getString("stillLat", "")); lon = Double.parseDouble(p.getString("stillLon", ""));
        }
        try { TripService.start(c, false, depT, lat, lon); } catch (Exception ignored) {}
    }
}
