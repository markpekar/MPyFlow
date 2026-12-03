"""Continuous blink & live log demo — great for testing Run (▶), Stop (■), and Switch (⏭)."""

import time
from machine import Pin

# Built-in LED pin (GPIO 2 on most ESP32 DevKit boards; adjust if needed)
led = Pin(2, Pin.OUT)

step = 0
print("Starting blink loop... Press Stop or Ctrl+C to interrupt.")
while True:
    step += 1
    led.value(1)
    print(f"[{step}] LED ON")
    time.sleep(0.5)

    led.value(0)
    print(f"[{step}] LED OFF")
    time.sleep(0.5)
