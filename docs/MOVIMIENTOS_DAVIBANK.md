# Movimientos e ingresos — estructura y reglas (HIFI MARKET)

Cómo se registran las entradas y salidas de las cuentas Davibank en AV CORE,
y cómo se automatiza su carga.

## Cuentas

| Cuenta | Tipo | Uso |
|---|---|---|
| DAVIBANK CORRIENTE (n.º 1561031858) | Corriente | Cuenta principal: ventas, proveedores, gastos |
| Davibank Ahorros | Ahorros | Reserva; se alimenta con traspasos desde la corriente |

- **Caja actual** = saldo inicial de cada cuenta + entradas − salidas. El flujo de caja parte de ahí.
- Los **traspasos** entre cuentas no son ingreso ni gasto: se registran con el botón "Traspaso entre cuentas".

## Convenciones de clasificación

| Movimiento del banco | Clasificación | Categoría | Concepto |
|---|---|---|---|
| Imp/Transacciones financieras (4x1000) | Financiero | Comisiones bancarias | Imp/Transacciones financieras |
| Com.Mes B.Virtual / Com.IVA Mes B.Vir | Financiero | Comisiones bancarias | **Separados**, nunca sumados ($90.000 + $17.100) |
| COM.POR RECAUDO, DEBITO IVA CONV CASH, DB COMISI | Financiero | Comisiones bancarias | Texto del banco |
| COMIS_COMP_INT (compra internacional con tarjeta) | Financiero | Comisiones bancarias | Comisión compra internacional tarjeta |
| CREDIBANCO (recaudo ACH, $31.119/mes) | Financiero | Comisiones bancarias | CREDITBANCO |
| DB RETENC, DB RTEICA, retenciones, pagos DIAN | Financiero | Impuestos | Texto del banco + cliente |
| Plan celular | Operacional | Servicios públicos | Pago Celular HiFi |
| Facebook / Meta (el anuncio) | Operacional | Publicidad | Publicidad Meta |
| Servicios de Juan Abril | Operacional | Nómina | PAGO SERVICIOS JUAN |
| Siigo | Administrativo | Contabilidad / Legal | Siigo |
| Pago de proveedores (Axxel, Audio Concept, LFL…) | Ventas | Pago a proveedor | N.º de factura del banco |
| Abono / pago de cliente | Ventas | Venta de productos | Venta {cliente} |

Las ventas y sus pagos a proveedor se **asocian a la orden** del cliente (venta directa o proyecto).

## Fecha de la venta

Una venta cuenta en el **mes en que entró la plata**, no en el mes en que se creó la orden.
`ordenes_ejecucion.fecha_venta` arranca en la fecha de creación y se adelanta sola al primer pago
del cliente asociado a la orden (migración 027, disparador `trg_ajustar_fecha_venta`).
El Análisis de ventas usa esa fecha.

## Carga automática del extracto

En **Finanzas → Movimientos → 📥 Importar extracto Davibank**:

1. Pegar las filas copiadas del Excel del banco (con o sin encabezados) o subir el `.xlsx`.
2. La plataforma clasifica cada fila con las reglas de arriba, sugiere la venta asociada por el
   nombre del cliente y marca como **duplicadas** las que ya estaban cargadas (misma fecha, tipo y monto).
3. Se revisa (lo marcado en amarillo no tuvo regla segura), se ajusta lo necesario y se confirma.

Código:
- Reglas y lector del extracto: `lib/davibank.ts` (para una regla nueva, agregarla a `REGLAS`).
- Previsualizar e importar: `app/actions/extracto.ts`.
- Pantalla: `components/admin/finanzas/ImportarExtracto.tsx`.

## Siguiente paso: sincronizar los correos de Davibank

Davibank envía una notificación por correo con cada movimiento. La idea es leer esos correos
(Gmail vía Composio) con una tarea programada, convertir cada uno en una fila del extracto y
pasarla por las mismas reglas (`leerExtracto` + `clasificar`), dejándola en una bandeja de
"por confirmar" o cargándola directo cuando la regla sea segura. Pendiente: confirmar a qué
buzón llegan las notificaciones y su formato.
