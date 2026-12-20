package ar.com.tydra.consumo;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(TripRecorderPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        if (TripStore.prefs(this).getBoolean("auto", false)) ActivityWatch.register(this);
        // Botón atrás de Android: lo resuelve la app (cerrar panel / volver al inicio); en el inicio, sale
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                try {
                    getBridge().getWebView().evaluateJavascript("(window.appBack && window.appBack()) || 'exit'", (v) -> {
                        if (v == null || v.contains("exit")) moveTaskToBack(true);
                    });
                } catch (Exception e) { moveTaskToBack(true); }
            }
        });
    }
}
