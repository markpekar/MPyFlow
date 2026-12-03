"""Helper library module — drag the 'lib' folder onto On Board to upload."""

import time
from machine import Pin


def pulse(pin_num: int = 2, count: int = 3, delay_ms: int = 150) -> None:
    led = Pin(pin_num, Pin.OUT)
    for _ in range(count):
        led.value(1)
        time.sleep_ms(delay_ms)
        led.value(0)
        time.sleep_ms(delay_ms)
