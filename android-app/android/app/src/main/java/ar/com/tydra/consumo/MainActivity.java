package ar.com.tydra.consumo;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(TripRecorderPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        if (TripStore.prefs(this).getBoolean("auto", false)) ActivityWatch.register(this);
    }
}
