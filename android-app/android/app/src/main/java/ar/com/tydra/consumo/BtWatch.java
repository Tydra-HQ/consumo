package ar.com.tydra.consumo;

import android.bluetooth.BluetoothDevice;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import org.json.JSONObject;

/** Bluetooth del auto: cuando el teléfono se conecta a un auto vinculado, arranca el viaje en ese auto; al desconectarse, lo termina. */
public class BtWatch extends BroadcastReceiver {
    static final long LOC_MAX_AGE = 6 * 3600_000L;

    static String carFor(Context c, String mac) {
        try { return new JSONObject(TripStore.prefs(c).getString("btCars", "{}")).optString(mac, ""); } catch (Exception e) { return ""; }
    }

    @Override public void onReceive(Context c, Intent intent) {
        BluetoothDevice d = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
        if (d == null) return;
        String mac; try { mac = d.getAddress(); } catch (SecurityException e) { return; }
        String car = carFor(c, mac);
        SharedPreferences p = TripStore.prefs(c);
        long now = System.currentTimeMillis();
        // Diagnóstico: último evento de Bluetooth que vio la app (se muestra en Mi auto)
        String name = ""; try { name = d.getName(); } catch (SecurityException ignored) {}
        boolean on = BluetoothDevice.ACTION_ACL_CONNECTED.equals(intent.getAction());
        p.edit().putString("btLastEv", (on ? "on" : "off") + "|" + (name == null ? mac : name) + "|" + car + "|" + now).apply();
        if (car.isEmpty()) return;
        if (BluetoothDevice.ACTION_ACL_CONNECTED.equals(intent.getAction())) {
            p.edit().putString("btCar", car).putLong("btConnT", now).putBoolean("btOn", true).apply();
            TripStore.clearStale(c);
            if (TripStore.isRecording(c)) { p.edit().putString("tripCar", car).apply(); return; }
            if (!p.getBoolean("auto", false)) return;
            double lat = Double.NaN, lon = Double.NaN;
            if (now - p.getLong("stillLocT", 0) < LOC_MAX_AGE && !p.getString("stillLat", "").isEmpty()) {
                lat = Double.parseDouble(p.getString("stillLat", "")); lon = Double.parseDouble(p.getString("stillLon", ""));
            }
            try { TripService.start(c, false, now, lat, lon); } catch (Exception ignored) {}
        } else if (BluetoothDevice.ACTION_ACL_DISCONNECTED.equals(intent.getAction())) {
            p.edit().putBoolean("btOn", false).putLong("btOffT", now).apply();
            if (TripStore.isRecording(c) && car.equals(p.getString("tripCar", ""))) {
                try { TripService.btOff(c); } catch (Exception ignored) {}
            }
        }
    }
}
