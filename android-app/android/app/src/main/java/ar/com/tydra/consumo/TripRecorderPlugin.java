package ar.com.tydra.consumo;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONArray;

/** Puente entre la app web y el registro de viajes nativo. */
@CapacitorPlugin(name = "TripRecorder", permissions = {
    @Permission(alias = "location", strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }),
    @Permission(alias = "activity", strings = { "android.permission.ACTIVITY_RECOGNITION" }),
    @Permission(alias = "notifications", strings = { "android.permission.POST_NOTIFICATIONS" }),
    @Permission(alias = "bt", strings = { "android.permission.BLUETOOTH_CONNECT" })
})
public class TripRecorderPlugin extends Plugin {

    private Context ctx() { return getContext(); }

    @PluginMethod public void configure(PluginCall call) {
        boolean auto = Boolean.TRUE.equals(call.getBoolean("auto", false));
        com.getcapacitor.JSObject bt = call.getObject("btCars", null);
        if (bt != null) TripStore.prefs(ctx()).edit().putString("btCars", bt.toString()).apply();
        TripStore.prefs(ctx()).edit().putBoolean("auto", auto)
            .putBoolean("chargingOnly", Boolean.TRUE.equals(call.getBoolean("chargingOnly", false))).apply();
        if (auto) ActivityWatch.register(ctx()); else ActivityWatch.unregister(ctx());
        call.resolve();
    }

    @PluginMethod public void start(PluginCall call) {
        TripService.start(ctx(), true, System.currentTimeMillis(), Double.NaN, Double.NaN);
        call.resolve();
    }

    @PluginMethod public void stop(PluginCall call) {
        if (TripStore.isRecording(ctx())) TripService.stop(ctx());
        call.resolve();
    }

    @PluginMethod public void status(PluginCall call) {
        TripStore.clearStale(ctx());
        SharedPreferences p = TripStore.prefs(ctx());
        JSObject r = new JSObject();
        r.put("recording", p.getBoolean("rec", false));
        r.put("manual", p.getBoolean("manual", true));
        r.put("startT", p.getLong("startT", 0));
        r.put("lastT", p.getLong("lastT", 0));
        r.put("km", p.getFloat("km", 0f));
        r.put("auto", p.getBoolean("auto", false));
        call.resolve(r);
    }

    @PluginMethod public void listFinished(PluginCall call) {
        JSObject r = new JSObject();
        try { r.put("trips", new JSArray(TripStore.finished(ctx()).toString())); } catch (Exception e) { r.put("trips", new JSArray()); }
        call.resolve(r);
    }

    @PluginMethod public void ack(PluginCall call) {
        try {
            JSONArray ids = call.getArray("ids");
            for (int i = 0; ids != null && i < ids.length(); i++) TripStore.ack(ctx(), ids.getString(i));
        } catch (Exception ignored) {}
        call.resolve();
    }

    private boolean granted(String perm) { return ContextCompat.checkSelfPermission(ctx(), perm) == PackageManager.PERMISSION_GRANTED; }

    @PluginMethod public void permState(PluginCall call) {
        JSObject r = new JSObject();
        r.put("location", granted(Manifest.permission.ACCESS_FINE_LOCATION));
        r.put("background", Build.VERSION.SDK_INT < 29 || granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION));
        r.put("activity", Build.VERSION.SDK_INT < 29 || granted("android.permission.ACTIVITY_RECOGNITION"));
        r.put("notifications", Build.VERSION.SDK_INT < 33 || granted("android.permission.POST_NOTIFICATIONS"));
        PowerManager pm = (PowerManager) ctx().getSystemService(Context.POWER_SERVICE);
        r.put("battery", pm == null || pm.isIgnoringBatteryOptimizations(ctx().getPackageName()));
        call.resolve(r);
    }

    @PluginMethod public void askPerms(PluginCall call) {
        requestPermissionForAliases(new String[] { "location", "activity", "notifications" }, call, "permsDone");
    }
    @PermissionCallback private void permsDone(PluginCall call) { permState(call); }

    /** Ubicación "todo el tiempo": Android la pide aparte (en las versiones nuevas abre la pantalla de permisos). */
    @PluginMethod public void askBackground(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 29 && !granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)) {
            ActivityCompat.requestPermissions(getActivity(), new String[] { Manifest.permission.ACCESS_BACKGROUND_LOCATION }, 77);
        }
        call.resolve();
    }

    @PluginMethod public void askBattery(PluginCall call) {
        try {
            Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + ctx().getPackageName()));
            getActivity().startActivity(i);
        } catch (Exception e) {
            getActivity().startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx().getPackageName())));
        }
        call.resolve();
    }

    // Dispositivos Bluetooth vinculados al teléfono (para elegir el del auto)
    private boolean btAllowed() { return Build.VERSION.SDK_INT < 31 || granted("android.permission.BLUETOOTH_CONNECT"); }
    @PluginMethod public void btDevices(PluginCall call) {
        JSObject r = new JSObject();
        r.put("perm", btAllowed());
        com.getcapacitor.JSArray list = new com.getcapacitor.JSArray();
        if (btAllowed()) {
            try {
                android.bluetooth.BluetoothManager bm = (android.bluetooth.BluetoothManager) ctx().getSystemService(Context.BLUETOOTH_SERVICE);
                android.bluetooth.BluetoothAdapter ad = bm != null ? bm.getAdapter() : null;
                r.put("enabled", ad != null && ad.isEnabled());
                if (ad != null) for (android.bluetooth.BluetoothDevice d : ad.getBondedDevices()) {
                    JSObject o = new JSObject(); o.put("mac", d.getAddress()); o.put("name", d.getName() == null ? d.getAddress() : d.getName()); list.put(o);
                }
            } catch (SecurityException ignored) {}
        }
        r.put("devices", list);
        SharedPreferences p = TripStore.prefs(ctx());
        r.put("btOn", p.getBoolean("btOn", false)); r.put("btCar", p.getString("btCar", ""));
        r.put("btLast", p.getString("btLastEv", ""));
        call.resolve(r);
    }
    @PluginMethod public void askBt(PluginCall call) {
        if (btAllowed()) { btDevices(call); return; }
        requestPermissionForAlias("bt", call, "btDone");
    }
    @PermissionCallback private void btDone(PluginCall call) { btDevices(call); }

    @PluginMethod public void openSettings(PluginCall call) {
        getActivity().startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx().getPackageName())));
        call.resolve();
    }

    @PluginMethod public void info(PluginCall call) {
        JSObject r = new JSObject();
        try {
            PackageInfo pi = ctx().getPackageManager().getPackageInfo(ctx().getPackageName(), 0);
            r.put("versionName", pi.versionName);
            r.put("versionCode", Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
        } catch (Exception ignored) {}
        r.put("sdk", Build.VERSION.SDK_INT);
        call.resolve(r);
    }
}
