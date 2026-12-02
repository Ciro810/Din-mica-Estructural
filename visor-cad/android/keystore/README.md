# Clave de firma para instalación directa

`visor-sideload.keystore` firma los APK que se compilan desde este repositorio
(alias `visor`, contraseñas `android`). **No es un secreto**: está en el repositorio a
propósito para que todos los APK —los compilados en un computador y los que genera
GitHub Actions— lleven la misma firma y Android permita actualizar la app instalada
sin tener que desinstalarla antes.

Consecuencia: cualquiera con acceso al repositorio puede firmar un APK que Android
aceptaría como actualización. Para instalar a mano en tu propio teléfono no importa,
pero **no uses esta clave para publicar** en Google Play ni para distribuir la app a
terceros. En ese caso crea una clave propia y pásala por variables de entorno:

```bash
keytool -genkeypair -keystore mi-clave.keystore -alias visor -keyalg RSA -keysize 2048 -validity 10000

VISOR_KEYSTORE=/ruta/mi-clave.keystore \
VISOR_KEYSTORE_PASSWORD=… VISOR_KEY_ALIAS=visor VISOR_KEY_PASSWORD=… \
./gradlew assembleRelease
```

Un APK firmado con otra clave no puede actualizar al anterior: habrá que desinstalar
la versión firmada con la clave de este repositorio.
