# Bot de trading · Capital.com

Bot que opera en Capital.com, con una web para controlarlo. Funciona en la pestaña abierta o 24/7 en Cloudflare.

## Publicar

GitHub → **Settings → Pages → Deploy from a branch** → elige la rama y `/ (root)`.

## Usar

1. En Capital.com activa 2FA y crea la clave en **Settings → API integrations**.
2. Abre la web, elige **Demo** y conéctate con tu correo, la API key y la contraseña de esa key.
3. En **Mercado** elige instrumentos, en **Estrategia** ajusta y pulsa **Probar con histórico**, y después **Iniciar bot**.

La barra superior es azul petróleo en demo y granate con dinero real.

| Vista | Qué muestra |
|---|---|
| Mercado | Precios, velas con las medias y señales de la estrategia, posiciones con su stop y objetivo, y registro del bot |
| Rendimiento | Resultado, desglose por instrumento, día o mes, y operaciones cerradas |
| Estrategia | Ajustes del bot y prueba con histórico |

En el gráfico: rueda o pellizco para ampliar, arrastrar para moverse, y flechas, `+` y `−` con el teclado. Los precios se actualizan cada 5 s en modo pestaña y cada 10 s en 24/7, solo con la vista abierta.

No subas nunca las claves al repositorio. En la pestaña solo están en memoria; en 24/7, en los secretos de Cloudflare.

## 24/7 en Cloudflare

El Worker `capital-bot` (carpeta `worker/`) se ejecuta cada minuto con la web cerrada. Usa solo piezas incluidas en el plan gratuito.

1. En Cloudflare: **Workers & Pages → capital-bot → Settings → Variables and Secrets**. Añade como **Secret**:
   - `CAPITAL_API_KEY`, `CAPITAL_IDENTIFIER` (tu correo) y `CAPITAL_PASSWORD` (la contraseña de la API key).
   - `BOT_PASSWORD`: una contraseña nueva de 16 caracteres o más, para entrar desde la web.
2. En la web elige **24/7 en Cloudflare** y **Demo**. Escribe la dirección del Worker (`capital-bot.….workers.dev`, visible en su página de Cloudflare) y `BOT_PASSWORD`.
3. Configura y pulsa **Iniciar bot**. Ya puedes cerrar la página.

La web no puede enviar órdenes libres al Worker: solo leer, iniciar, detener y cerrar una posición. Demo y Real tienen configuración y diario separados.

Para publicar cambios del Worker: `npx wrangler deploy` dentro de `worker/`. Conserva las variables puestas en Cloudflare. El origen permitido está en `worker/wrangler.jsonc`.

## Cómo opera

- Vienen 20 instrumentos por defecto: 8 índices, 4 materias primas, 5 divisas y 3 criptomonedas. Al conectar, la web quita los que tu cuenta no ofrezca.
- **Posiciones a la vez** limita cuántas puede tener abiertas en total, aunque vigile los 20. **Operaciones al día** limita cuántas abre el bot en un día UTC (5 por defecto); las que abras tú no cuentan.
- **Pérdida diaria / semanal**: al perder ese % del saldo (3 y 6 por defecto) no abre más hasta el día o el lunes siguiente (UTC).
- **Pérdidas seguidas**: tras esa racha de operaciones del bot (5 por defecto) descansa 24 horas y vuelve a contar desde cero.
- **Abrir desde / hasta** es el horario para abrir, en la hora del equipo desde el que lo inicias. Horas iguales: todo el día. Puede cruzar la medianoche. Fuera de él no cierra nada.
- Revisa cada vela cerrada. Solo compra por encima de la EMA 200 y solo vende por debajo.
- Entradas: cruce EMA 9/21, o RSI 14 saliendo de 30/70.
- Toda orden lleva stop (× ATR 14) y objetivo. El tamaño sale del riesgo por operación.
- No abre si está en pausa por pérdidas, se llega al máximo de operaciones, es fuera de horario, ya hay posición en ese instrumento o el spread supera el 20 % del stop.

## Prueba con histórico

Usa hasta 3000 velas por instrumento. El veredicto mira si la media por operación se separa de cero más de 3 errores estándar. En la fila «Todos» compara días en lugar de operaciones, porque muchos instrumentos se mueven a la vez.

| Veredicto | Significa |
|---|---|
| Supera el equilibrio | Ganó con claridad en ese histórico y en los 8 casos de resistencia |
| Frágil | Ganó con claridad, pero pierde en alguno de los 8 casos |
| Pierde | Perdió con claridad |
| Puede ser azar | La diferencia no basta para decirlo |
| Pocos datos | Menos de 30 operaciones |

**Resistencia** repite la prueba con el doble de spread, con el stop y el objetivo un 25 % más cortos y más largos, y en cada tercio del histórico. Ganar en los 8 casos no demuestra nada por sí solo; perder en alguno es mala señal.

La tasa nocturna es la que publica Capital.com hoy (`overnightFee`, % diario sobre el valor de la posición), aplicada a cada noche. Las que serían a favor no se suman.

El mínimo de aciertos para no perder, sin contar costes, es 1 / (1 + objetivo): con objetivo 2, un 33 %.

## Rendimiento

- Los importes salen del historial de Capital.com: operaciones cerradas, tasas nocturnas y comisiones. Los ingresos y retiradas no cuentan como ganancia.
- La web compara la suma de movimientos con el saldo y avisa si no cuadra.
- El diario del bot (entrada, salida, motivo, R) y el registro se guardan en este navegador, o en Cloudflare en 24/7. Las operaciones que no están en ese diario figuran como «Otra». **Exportar CSV** guarda una copia.
- **Solo el bot** no incluye tasas: la API no indica a qué posición corresponden.

## Límites

- En modo pestaña solo funciona con ella abierta y el equipo encendido. No uses los dos modos a la vez en la misma cuenta.
- Máximo 30 instrumentos. En 24/7, si se supera un límite gratuito de Cloudflare, el bot falla hasta que se renueva; las posiciones conservan su stop y su objetivo.
- En modo pestaña la API bloquea `DELETE` y `PUT` (CORS): **Cerrar** envía una orden opuesta, y requiere el modo de cobertura desactivado.
- Usa la cuenta activa por defecto en Capital.com.
- No admite acciones.
- «Hoy» y las pérdidas diaria y semanal se miden sobre el saldo: un ingreso o una retirada los altera.

Operar con CFD puede hacerte perder dinero. Ninguna estrategia incluida garantiza beneficios.

## Pruebas

```bash
node --test tests/*.mjs
```

Referencia: <https://open-api.capital.com/>
