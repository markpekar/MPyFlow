"""Quick board status & temperature check — great for testing amber Switch (⏭)."""

import gc
import sys

print("Platform:", sys.platform)
print("MicroPython:", sys.version)
print("Free RAM:", gc.mem_free(), "bytes")

try:
    import esp32

    if hasattr(esp32, "mcu_temperature"):
        print("MCU Temperature:", esp32.mcu_temperature(), "C")
    elif hasattr(esp32, "raw_temperature"):
        temp_c = (esp32.raw_temperature() - 32) * 5 / 9
        print("Internal Temperature:", round(temp_c, 1), "C")
except ImportError:
    print("Temperature sensor: not available on this port")
