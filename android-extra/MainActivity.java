package com.hackerbones.pulse;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Pulse's own native plugin: the Pocket Option connection and login screen.
        registerPlugin(PoSocketPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
