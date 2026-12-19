package com.jarvis.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;

import org.json.JSONObject;

/**
 * 短信到达广播：新短信实时读到后以 device_event(sms_received) 转发给 Bridge
 * （用于自动记账等）。只读转发，不拦截、不修改短信。
 */
public class SmsPushReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            if (intent == null || !Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) return;
            SmsMessage[] messages = Telephony.Sms.Intents.getMessagesFromIntent(intent);
            if (messages == null || messages.length == 0) return;

            String sender = "";
            StringBuilder body = new StringBuilder();
            for (SmsMessage msg : messages) {
                if (msg == null) continue;
                String address = msg.getOriginatingAddress();
                if (address != null && !address.isEmpty()) sender = address;
                String part = msg.getMessageBody();
                if (part != null) body.append(part);
            }
            String text = body.toString().trim();
            if (text.isEmpty()) return;

            long now = System.currentTimeMillis();
            JSONObject event = new JSONObject();
            event.put("id", "evt_" + now + "_sms" + Math.abs((sender + "|" + text).hashCode() % 100000));
            event.put("kind", "sms_received");
            event.put("package", "sms");
            event.put("app", "短信");
            event.put("title", sender);
            event.put("text", text.length() > 1500 ? text.substring(0, 1500) : text);
            event.put("at", now);

            NotifyService.queueDeviceEvent(context, event);
            NotifyService.flushPendingDeviceEvents(context);
        } catch (Exception ignored) {
        }
    }
}
