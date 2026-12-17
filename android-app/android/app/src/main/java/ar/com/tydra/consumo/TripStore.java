package ar.com.tydra.consumo;

import android.content.Context;
import android.content.SharedPreferences;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.FileWriter;
import java.nio.charset.StandardCharsets;

/** Guarda el viaje en curso (puntos en un archivo) y los viajes terminados hasta que la app los procesa. */
final class TripStore {
    static final String PREFS = "trip_recorder";
    private TripStore() {}

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE); }
    static File dir(Context c, String name) { File d = new File(c.getFilesDir(), name); if (!d.exists()) d.mkdirs(); return d; }
    static File current(Context c) { return new File(dir(c, "trip"), "current.jsonl"); }

    static boolean isRecording(Context c) { return prefs(c).getBoolean("rec", false); }

    static synchronized void begin(Context c, boolean manual, long depT, double depLat, double depLon) {
        current(c).delete();
        prefs(c).edit().putBoolean("rec", true).putBoolean("manual", manual).putLong("startT", depT)
            .putLong("depT", depT).putString("depLat", Double.toString(depLat)).putString("depLon", Double.toString(depLon))
            .putFloat("km", 0f).putLong("lastT", 0).putString("lastLat", "").putString("lastLon", "").apply();
        // Si el teléfono está conectado al Bluetooth de un auto vinculado, el viaje es de ese auto
        SharedPreferences p = prefs(c);
        boolean btNow = p.getBoolean("btOn", false) && System.currentTimeMillis() - p.getLong("btConnT", 0) < 12 * 3600_000L;
        p.edit().putString("tripCar", btNow ? p.getString("btCar", "") : "").apply();
    }

    /** Agrega una lectura: [t ms, lat, lon, velocidad m/s (-1 si no hay), precisión m] */
    static synchronized void add(Context c, long t, double lat, double lon, float v, float acc) {
        try (FileWriter w = new FileWriter(current(c), true)) {
            w.write("[" + t + "," + lat + "," + lon + "," + v + "," + acc + "]\n");
        } catch (Exception ignored) {}
        SharedPreferences p = prefs(c);
        SharedPreferences.Editor e = p.edit().putLong("lastT", t);
        if (acc <= 50) {
            String la = p.getString("lastLat", ""), lo = p.getString("lastLon", "");
            if (!la.isEmpty()) {
                float[] r = new float[1];
                android.location.Location.distanceBetween(Double.parseDouble(la), Double.parseDouble(lo), lat, lon, r);
                if (r[0] < 2000) e.putFloat("km", p.getFloat("km", 0f) + r[0] / 1000f);
            }
            e.putString("lastLat", Double.toString(lat)).putString("lastLon", Double.toString(lon));
        }
        e.apply();
    }

    /** Si quedó marcado "grabando" pero hace más de 20 min que no llegan lecturas (el sistema cerró el servicio), se cierra. */
    static synchronized void clearStale(Context c) {
        SharedPreferences p = prefs(c);
        if (!p.getBoolean("rec", false)) return;
        long last = Math.max(p.getLong("lastT", 0), p.getLong("startT", 0));
        if (System.currentTimeMillis() - last > 20 * 60_000L) finish(c);
    }

    /** Cierra el viaje en curso y lo deja en la lista de terminados. */
    static synchronized void finish(Context c) {
        SharedPreferences p = prefs(c);
        if (!p.getBoolean("rec", false)) return;
        try {
            JSONArray pts = new JSONArray();
            File f = current(c);
            if (f.exists()) {
                try (BufferedReader r = new BufferedReader(new FileReader(f))) {
                    String line; while ((line = r.readLine()) != null) { if (!line.isEmpty()) pts.put(new JSONArray(line)); }
                }
            }
            if (pts.length() > 1) {
                JSONObject o = new JSONObject();
                long startT = p.getLong("startT", System.currentTimeMillis());
                o.put("id", "n-" + startT);
                o.put("manual", p.getBoolean("manual", false));
                JSONObject dep = new JSONObject();
                dep.put("t", p.getLong("depT", startT));
                String la = p.getString("depLat", "NaN"), lo = p.getString("depLon", "NaN");
                if (!la.equals("NaN")) { dep.put("lat", Double.parseDouble(la)); dep.put("lon", Double.parseDouble(lo)); }
                o.put("departure", dep);
                String car = p.getString("tripCar", "");
                if (!car.isEmpty()) o.put("car", car);
                o.put("points", pts);
                try (FileOutputStream out = new FileOutputStream(new File(dir(c, "done"), "n-" + startT + ".json"))) {
                    out.write(o.toString().getBytes(StandardCharsets.UTF_8));
                }
            }
            f.delete();
        } catch (Exception ignored) {}
        // Donde terminó el viaje es el punto de partida del próximo (se descarta la ubicación vieja de "quieto")
        String la = p.getString("lastLat", ""), lo = p.getString("lastLon", "");
        SharedPreferences.Editor e = p.edit().putBoolean("rec", false).putLong("endT", System.currentTimeMillis());
        if (!la.isEmpty()) e.putString("stillLat", la).putString("stillLon", lo).putLong("stillLocT", System.currentTimeMillis());
        else e.remove("stillLat").remove("stillLon").remove("stillLocT");
        e.apply();
    }

    static JSONArray finished(Context c) {
        JSONArray out = new JSONArray();
        File[] fs = dir(c, "done").listFiles();
        if (fs == null) return out;
        for (File f : fs) {
            try (BufferedReader r = new BufferedReader(new FileReader(f))) {
                StringBuilder sb = new StringBuilder(); String line;
                while ((line = r.readLine()) != null) sb.append(line);
                out.put(new JSONObject(sb.toString()));
            } catch (Exception ignored) {}
        }
        return out;
    }

    static void ack(Context c, String id) { new File(dir(c, "done"), id + ".json").delete(); }
}
