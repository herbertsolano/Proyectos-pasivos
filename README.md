# Bot de trading · Capital.com

Web estática que opera en Capital.com desde el navegador. Sin servidor ni dependencias.

## Publicar

GitHub → **Settings → Pages → Deploy from a branch** → elige la rama y `/ (root)`.

## Usar

1. En Capital.com activa 2FA y crea la clave en **Settings → API integrations**.
2. Abre la web, elige **Demo** y conéctate con tu correo, la API key y la contraseña de esa key.
3. Elige instrumentos, pulsa **Probar con histórico** y después **Iniciar bot**.

No subas nunca las claves al repositorio: se escriben en la web y solo están en memoria.

## Cómo opera

- Revisa cada vela cerrada. Solo compra por encima de la EMA 200 y solo vende por debajo.
- Entradas: cruce EMA 9/21, o RSI 14 saliendo de 30/70.
- Toda orden lleva stop (× ATR 14) y objetivo. El tamaño sale del riesgo por operación.
- No abre si se alcanza la pérdida diaria (día UTC), ya hay posición en ese instrumento o el spread supera el 20 % del stop.

## Rendimiento

- Los importes salen del historial de Capital.com: operaciones cerradas, tasas nocturnas y comisiones. Los ingresos y retiradas no cuentan como ganancia.
- La web compara la suma de movimientos con el saldo y avisa si no cuadra.
- El diario del bot (entrada, salida, motivo, R) y el registro se guardan en este navegador. Desde otro, esas operaciones figuran como «Otra». **Exportar CSV** guarda una copia.
- **Solo el bot** no incluye tasas: la API no indica a qué posición corresponden.

## Límites

- Solo funciona con la pestaña abierta y el equipo encendido.
- La API bloquea `DELETE` y `PUT` desde navegadores (CORS): **Cerrar** envía una orden opuesta, y requiere el modo de cobertura desactivado.
- Usa la cuenta activa por defecto en Capital.com.
- No admite acciones.
- «Hoy» y la pérdida diaria se miden sobre el saldo: un ingreso o una retirada ese día los altera.

Operar con CFD puede hacerte perder dinero. Ninguna estrategia incluida garantiza beneficios.

## Pruebas

```bash
node --test tests/*.mjs
```

Referencia: <https://open-api.capital.com/>
