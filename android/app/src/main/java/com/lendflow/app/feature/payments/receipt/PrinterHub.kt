package com.lendflow.app.feature.payments.receipt

import android.annotation.SuppressLint
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothProfile
import android.bluetooth.BluetoothSocket
import android.bluetooth.BluetoothStatusCodes
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException

/** Where the registered printer stands, shown in the print popup. */
sealed class PrinterStatus {
    /** no printer registered on this device yet */
    data object None : PrinterStatus()
    data object NoBluetooth : PrinterStatus()
    data object BluetoothOff : PrinterStatus()
    /** Nearby devices (Bluetooth) permission not given yet */
    data object NeedsPermission : PrinterStatus()
    data class Connecting(val name: String) : PrinterStatus()
    data class Connected(val name: String) : PrinterStatus()
    /** registered, but off or out of range: it is connected again as soon as it can be reached */
    data class Offline(val name: String) : PrinterStatus()
}

/**
 * Keeps this device connected to its registered Bluetooth printer.
 *
 *  - The printer is remembered on the device (ReceiptPrefs). When none is registered yet and exactly one paired
 *    device looks like a printer, that one is registered automatically.
 *  - While the app is open it connects by itself, and reconnects when the printer is turned off and on again,
 *    when Bluetooth is turned off and on, or when the phone or tablet was restarted and the app opened again.
 *  - Bluetooth events (link lost, link up, Bluetooth on/off, pairing) wake the loop at once; otherwise it retries
 *    every few seconds while the app is in the foreground, and stops trying in the background.
 *  - Printing uses the open connection (Bluetooth Classic socket or BLE GATT session); if it was lost, it connects
 *    again first and retries once.
 */
@SuppressLint("MissingPermission")
object PrinterHub {
    private lateinit var app: Context
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Mutex()
    private val wake = Channel<Unit>(Channel.CONFLATED)
    private val _status = MutableStateFlow<PrinterStatus>(PrinterStatus.None)
    val status: StateFlow<PrinterStatus> = _status

    private var loop: Job? = null
    @Volatile private var classic: BluetoothSocket? = null
    @Volatile private var classicAddress: String? = null
    @Volatile private var ble: BleSession? = null

    fun init(ctx: Context) {
        if (::app.isInitialized) return
        app = ctx.applicationContext
        val filter = IntentFilter().apply {
            addAction(BluetoothAdapter.ACTION_STATE_CHANGED)
            addAction(BluetoothDevice.ACTION_ACL_CONNECTED)
            addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED)
            addAction(BluetoothDevice.ACTION_BOND_STATE_CHANGED)
        }
        ContextCompat.registerReceiver(app, events, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        refreshStatus()
    }

    /** The app came to the foreground (opened, or back from another app): connect now and keep trying. */
    fun onForeground() {
        if (!::app.isInitialized) return
        if (loop?.isActive != true) loop = scope.launch { run() }
        nudge()
    }

    /** The app went to the background: stop retrying (an open connection is kept for the next print). */
    fun onBackground() {
        loop?.cancel()
        loop = null
    }

    /** A printer was chosen or forgotten: drop the old connection and connect to the registered one. */
    fun printerChanged() {
        scope.launch { lock.withLock { closeAll() } ; refreshStatus(); nudge() }
    }

    /** Check again now (e.g. after the Bluetooth permission was given). */
    fun nudge() { wake.trySend(Unit) }

    private val events = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val target = ReceiptPrefs.printer(app)
            val device: BluetoothDevice? = if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
                else @Suppress("DEPRECATION") intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
            val ours = target != null && device != null && device.address.equals(target.address, ignoreCase = true)
            when (intent.action) {
                BluetoothAdapter.ACTION_STATE_CHANGED -> {
                    val state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, -1)
                    if (state == BluetoothAdapter.STATE_OFF || state == BluetoothAdapter.STATE_TURNING_OFF) {
                        scope.launch { lock.withLock { closeAll() }; refreshStatus() }
                    } else if (state == BluetoothAdapter.STATE_ON) nudge()
                }
                BluetoothDevice.ACTION_ACL_DISCONNECTED -> if (ours) {
                    // the printer was turned off or went out of range
                    scope.launch {
                        lock.withLock { if (target!!.type == PrinterType.Classic) closeClassic() }
                        _status.value = PrinterStatus.Offline(target!!.name)
                        nudge()
                    }
                }
                BluetoothDevice.ACTION_ACL_CONNECTED -> if (ours) nudge()
                BluetoothDevice.ACTION_BOND_STATE_CHANGED -> nudge()
            }
        }
    }

    /** Connected now? */
    private fun isConnected(target: SavedPrinter): Boolean = when (target.type) {
        PrinterType.Classic -> classic?.isConnected == true && classicAddress.equals(target.address, ignoreCase = true)
        PrinterType.Ble -> ble?.let { it.address.equals(target.address, ignoreCase = true) && it.events.isConnected } == true
    }

    /** The registered printer, or the only paired device that looks like a printer (then registered). */
    private fun registered(): SavedPrinter? {
        ReceiptPrefs.printer(app)?.let { return it }
        if (Bt.missing(app, false).isNotEmpty() || !Bt.isEnabled(app)) return null
        val candidates = try {
            Bt.adapter(app)?.bondedDevices.orEmpty().filter { d ->
                val uuids = d.uuids?.map { it.uuid }.orEmpty()
                looksLikePrinter(d.name, uuids)
            }
        } catch (_: SecurityException) { emptyList() }
        val only = candidates.singleOrNull() ?: return null
        val p = SavedPrinter(only.address, if (only.type == BluetoothDevice.DEVICE_TYPE_LE) PrinterType.Ble else PrinterType.Classic, only.name ?: "Bluetooth printer")
        ReceiptPrefs.savePrinter(app, p)
        return p
    }

    private fun refreshStatus() {
        if (!::app.isInitialized) return
        _status.value = when {
            Bt.adapter(app) == null -> PrinterStatus.NoBluetooth
            Bt.missing(app, false).isNotEmpty() -> if (ReceiptPrefs.printer(app) == null) PrinterStatus.None else PrinterStatus.NeedsPermission
            !Bt.isEnabled(app) -> PrinterStatus.BluetoothOff
            else -> {
                val t = registered()
                when {
                    t == null -> PrinterStatus.None
                    isConnected(t) -> PrinterStatus.Connected(t.name)
                    _status.value is PrinterStatus.Connecting -> _status.value
                    else -> PrinterStatus.Offline(t.name)
                }
            }
        }
    }

    private suspend fun run() {
        var wait = 4_000L
        while (scope.isActive) {
            refreshStatus()
            val target = registered()
            val ready = target != null && Bt.adapter(app) != null && Bt.missing(app, false).isEmpty() && Bt.isEnabled(app)
            if (ready && !isConnected(target!!)) {
                _status.value = PrinterStatus.Connecting(target.name)
                val ok = try { lock.withLock { connect(target) }; true } catch (_: Exception) { false }
                _status.value = if (ok) PrinterStatus.Connected(target.name) else PrinterStatus.Offline(target.name)
                wait = if (ok) 15_000L else (wait * 3 / 2).coerceAtMost(20_000L)
            } else if (ready) {
                wait = 15_000L // connected: a health check now and then; link loss wakes us at once
            }
            // a Bluetooth event or a print ends the wait early, and starts the retries quickly again
            if (withTimeoutOrNull(wait) { wake.receive() } != null) wait = 4_000L
        }
    }

    /** Prints [data] on [target] over the open connection (connecting first if needed) and returns its name. */
    suspend fun print(ctx: Context, target: SavedPrinter, data: ByteArray): String {
        if (!::app.isInitialized) init(ctx)
        return withContext(Dispatchers.IO) {
            val adapter = Bt.adapter(app) ?: throw PrintError("This device has no Bluetooth.")
            if (!Bt.isEnabled(app)) throw PrintError("Bluetooth is turned off. Turn it on and try again.")
            if (Bt.missing(app, false).isNotEmpty()) throw PrintError("Allow LendFlow to use Nearby devices (Bluetooth) to print.")
            try {
                lock.withLock {
                    _status.value = PrinterStatus.Connecting(target.name)
                    when (target.type) {
                        PrinterType.Classic -> printClassicJob(adapter, target, data)
                        PrinterType.Ble -> try {
                            if (!isConnected(target)) connect(target, adapter)
                            send(target, data)
                        } catch (e: PrintError) {
                            // the link may have dropped since the last print: connect again once and resend
                            closeAll()
                            connect(target, adapter)
                            send(target, data)
                        }
                    }
                    _status.value = PrinterStatus.Connected(target.name)
                }
            } catch (e: SecurityException) {
                _status.value = PrinterStatus.NeedsPermission
                throw PrintError("Bluetooth permission was denied. Allow Nearby devices for LendFlow in Settings.")
            } catch (e: Exception) {
                _status.value = PrinterStatus.Offline(target.name)
                nudge()
                throw e
            }
            target.name
        }
    }

    /**
     * One print job on a Bluetooth Classic printer, on a connection of its own. Many printers close their end of an
     * idle connection without the phone noticing: writing to the connection kept since the app opened then "works"
     * but nothing prints. So the kept connection (which only shows that the printer is there) is closed, a fresh one
     * is opened, the data is written, the printer is given time to take it all, and the connection is closed — as
     * before automatic connection. The loop opens the presence connection again afterwards.
     */
    private suspend fun printClassicJob(adapter: BluetoothAdapter, target: SavedPrinter, data: ByteArray) {
        closeClassic()
        delay(300) // printers that take one connection at a time need a moment after the previous one closed
        var last: Exception? = null
        for (attempt in 1..2) {
            try {
                connectClassic(adapter, target)
                send(target, data)
                // the printer's buffer is small: wait until it has taken everything before closing
                delay((600L + data.size / 8).coerceAtMost(20_000L))
                closeClassic()
                scope.launch { delay(2_000); nudge() } // reopen the presence connection
                return
            } catch (e: PrintError) {
                last = e
                closeClassic()
                delay(800)
            }
        }
        throw last ?: PrintError("Could not print on ${target.name}.")
    }

    // -----------------------------------------------------------------------
    // connecting (called with [lock] held)
    // -----------------------------------------------------------------------
    private suspend fun connect(target: SavedPrinter, adapter: BluetoothAdapter = Bt.adapter(app)!!) {
        when (target.type) {
            PrinterType.Classic -> connectClassic(adapter, target)
            PrinterType.Ble -> connectBle(adapter, target)
        }
    }

    private fun closeAll() {
        closeClassic()
        ble?.let { s -> try { s.gatt.disconnect(); s.gatt.close() } catch (_: Exception) {} }
        ble = null
    }

    private fun closeClassic() {
        try { classic?.close() } catch (_: IOException) {}
        classic = null
        classicAddress = null
    }

    private fun connectClassic(adapter: BluetoothAdapter, target: SavedPrinter) {
        closeClassic()
        val device = try { adapter.getRemoteDevice(target.address) } catch (_: IllegalArgumentException) {
            throw PrintError("The saved printer address is not valid. Choose your printer again.")
        }
        try { adapter.cancelDiscovery() } catch (_: Exception) {}
        val attempts: List<() -> BluetoothSocket> = listOf(
            { device.createRfcommSocketToServiceRecord(SPP_UUID) },
            { device.createInsecureRfcommSocketToServiceRecord(SPP_UUID) },
            // some printers only answer on channel 1 without an SDP record
            { device.javaClass.getMethod("createRfcommSocket", Int::class.javaPrimitiveType).invoke(device, 1) as BluetoothSocket },
        )
        for (make in attempts) {
            var s: BluetoothSocket? = null
            try {
                s = make()
                s.connect()
                classic = s
                classicAddress = target.address
                return
            } catch (e: SecurityException) {
                throw e
            } catch (_: Exception) {
                try { s?.close() } catch (_: IOException) {}
            }
        }
        throw PrintError("Could not connect to ${target.name}. Make sure the printer is on, paired, nearby and not connected to another phone.")
    }

    private class GattEvents(val onLost: () -> Unit) : BluetoothGattCallback() {
        val connected = CompletableDeferred<Boolean>()
        val discovered = CompletableDeferred<Boolean>()
        val writes = Channel<Int>(Channel.UNLIMITED)
        @Volatile var isConnected = false

        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            if (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                isConnected = true
                connected.complete(true)
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                val was = isConnected
                isConnected = false
                connected.complete(false)
                discovered.complete(false)
                writes.trySend(-1)
                if (was) onLost()
            }
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            discovered.complete(status == BluetoothGatt.GATT_SUCCESS)
        }

        override fun onCharacteristicWrite(gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int) {
            writes.trySend(status)
        }
    }

    private class BleSession(val address: String, val gatt: BluetoothGatt, val ch: BluetoothGattCharacteristic, val noResponse: Boolean, val events: GattEvents)

    private fun BluetoothGattCharacteristic.writable(): Boolean =
        properties and (BluetoothGattCharacteristic.PROPERTY_WRITE or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0

    private suspend fun connectBle(adapter: BluetoothAdapter, target: SavedPrinter) {
        ble?.let { s -> if (s.address == target.address && s.events.isConnected) return }
        ble?.let { s -> try { s.gatt.disconnect(); s.gatt.close() } catch (_: Exception) {} }
        ble = null
        val device = try { adapter.getRemoteDevice(target.address) } catch (_: IllegalArgumentException) {
            throw PrintError("The saved printer address is not valid. Choose your printer again.")
        }
        val events = GattEvents {
            // the printer was turned off or went out of range: reconnect when it is back
            _status.value = PrinterStatus.Offline(target.name)
            nudge()
        }
        val gatt = device.connectGatt(app, false, events, BluetoothDevice.TRANSPORT_LE)
            ?: throw PrintError("Could not connect to ${target.name}.")
        try {
            val ok = withTimeoutOrNull(12_000) { events.connected.await() } ?: false
            if (!ok) throw PrintError("Could not connect to ${target.name}. Make sure the printer is on and nearby.")
            gatt.discoverServices()
            val found = withTimeoutOrNull(12_000) { events.discovered.await() } ?: false
            if (!found) throw PrintError("${target.name} did not respond. Turn the printer off and on, then try again.")
            val services = gatt.services.orEmpty()
            // the printer services first (like the web's optionalServices), then any other writable channel
            val preferred = services.filter { it.uuid in PRINTER_SERVICES }
            val others = services.filter { it.uuid !in PRINTER_SERVICES && !it.uuid.toString().matches(Regex("0000180[01a]-.*")) }
            val ch = (preferred + others).asSequence().flatMap { it.characteristics.orEmpty().asSequence() }.firstOrNull { it.writable() }
                ?: throw PrintError("This device has no printable channel. Choose your thermal printer from the list.")
            val noResponse = ch.properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE != 0
            ble = BleSession(target.address, gatt, ch, noResponse, events)
        } catch (e: Exception) {
            try { gatt.disconnect(); gatt.close() } catch (_: Exception) {}
            throw e
        }
    }

    // -----------------------------------------------------------------------
    // sending (called with [lock] held, after connect)
    // -----------------------------------------------------------------------
    private suspend fun send(target: SavedPrinter, data: ByteArray) {
        when (target.type) {
            PrinterType.Classic -> {
                val out = classic?.outputStream ?: throw PrintError("${target.name} is not connected.")
                try {
                    var i = 0
                    while (i < data.size) {
                        val n = minOf(256, data.size - i)
                        out.write(data, i, n)
                        out.flush()
                        i += n
                        delay(12)
                    }
                } catch (e: IOException) {
                    closeClassic()
                    throw PrintError("The connection to ${target.name} was lost while printing. Try again.")
                }
            }
            PrinterType.Ble -> sendBle(target, data)
        }
    }

    @Suppress("DEPRECATION")
    private fun writeChunk(s: BleSession, part: ByteArray, type: Int): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            s.gatt.writeCharacteristic(s.ch, part, type) == BluetoothStatusCodes.SUCCESS
        } else {
            s.ch.writeType = type
            s.ch.value = part
            s.gatt.writeCharacteristic(s.ch)
        }

    private suspend fun sendBle(target: SavedPrinter, data: ByteArray) {
        val s = ble ?: throw PrintError("${target.name} is not connected.")
        while (s.events.writes.tryReceive().isSuccess) { /* drain stale callbacks */ }
        val type = if (s.noResponse) BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE else BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
        // small chunks: many printers have a 20-byte BLE MTU and drop data on larger writes
        val chunk = 20
        var i = 0
        while (i < data.size) {
            val part = data.copyOfRange(i, minOf(i + chunk, data.size))
            var tries = 0
            while (!writeChunk(s, part, type)) {
                if (!s.events.isConnected) throw PrintError("${target.name} disconnected while printing. Try again.")
                if (++tries > 200) throw PrintError("${target.name} is not accepting data. Try again.")
                delay(10)
            }
            if (s.noResponse) {
                withTimeoutOrNull(1_000) { s.events.writes.receive() }
                delay(8)
            } else {
                val status = withTimeoutOrNull(5_000) { s.events.writes.receive() }
                    ?: throw PrintError("${target.name} stopped responding while printing.")
                if (status != BluetoothGatt.GATT_SUCCESS) throw PrintError("${target.name} rejected the data (error $status).")
            }
            i += chunk
        }
    }
}
