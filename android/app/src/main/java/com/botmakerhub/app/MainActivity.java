package com.botmakerhub.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.view.Window;
import android.view.WindowManager;

import androidx.activity.OnBackPressedCallback;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationChannelCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;

/**
 * Capacitor bridge activity. We proactively request the runtime CAMERA permission on launch so the WebView's
 * getUserMedia (used by the in-app QR scanner) is grantable — Capacitor's WebChromeClient will approve the
 * WebView camera resource once the app-level permission is held.
 */
public class MainActivity extends BridgeActivity {

    private static final int REQ_CAMERA = 4321;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // A local plugin is registered before the bridge starts, which super.onCreate does.
        registerPlugin(ApkUpdater.class);
        registerPlugin(KeepAwake.class);
        super.onCreate(savedInstanceState);
        createWaitingChannel();

        // Back closes what the web app has open (useBack.ts) before it leaves the app. The page is asked, not the
        // WebView's history: that passes over what the page added to it with no touch before.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                getBridge().getWebView().evaluateJavascript("window.botmakerBack?.() === true", closed -> {
                    if ("true".equals(closed)) return;
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    setEnabled(true);
                });
            }
        });

        // Draw under the display cutout in landscape too, instead of letterboxing with the default (light)
        // window background — that letterbox is the "thick white border" seen when the phone is sideways.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
                != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
        }
    }

    /**
     * The channel the wake push shows on: it pops up, sounds and vibrates. The manifest names it as FCM's default, as
     * the push names none. Android keeps a channel's vibration as first created, so another pattern needs a new id.
     */
    private void createWaitingChannel() {
        NotificationManagerCompat.from(this).createNotificationChannel(
                new NotificationChannelCompat.Builder(getString(R.string.waiting_channel_id),
                        NotificationManagerCompat.IMPORTANCE_HIGH)
                        .setName(getString(R.string.waiting_channel_name))
                        .setVibrationEnabled(true)
                        .setVibrationPattern(new long[]{0, 400, 200, 400})
                        .build());
    }

    /**
     * The phone changed between light and dark while the app is open. The manifest keeps the activity, so that the
     * live connection stays, and the theme's bar colours are read only at its creation: set them again here.
     */
    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        Window window = getWindow();
        window.setBackgroundDrawableResource(R.color.app_background);
        window.setStatusBarColor(ContextCompat.getColor(this, R.color.app_status));
        window.setNavigationBarColor(ContextCompat.getColor(this, R.color.app_navigation));
        boolean light = getResources().getBoolean(R.bool.light_look);
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(light);
        // As in the theme: before Android 8.1 the navigation bar is dark in both looks (values/look.xml).
        bars.setAppearanceLightNavigationBars(light && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1);
    }
}
