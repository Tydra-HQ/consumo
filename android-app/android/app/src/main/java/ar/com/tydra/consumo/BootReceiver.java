package ar.com.tydra.consumo;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Al prender el teléfono o actualizar la app, vuelve a activar la detección automática si estaba encendida. */
public class BootReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent intent) {
        TripStore.clearStale(c);
        if (TripStore.prefs(c).getBoolean("auto", false)) ActivityWatch.register(c);
    }
}
