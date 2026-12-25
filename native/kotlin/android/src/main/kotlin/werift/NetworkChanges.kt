package werift

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network

/**
 * Calls [TurnServer.networkChanged] whenever the default network of the device
 * changes, until the returned object is closed. Close it before the server.
 */
fun TurnServer.followNetworkChanges(context: Context): AutoCloseable {
    val connectivity = context.getSystemService(ConnectivityManager::class.java)
    val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = networkChanged()

        override fun onLost(network: Network) = networkChanged()
    }
    connectivity.registerDefaultNetworkCallback(callback)
    return AutoCloseable { connectivity.unregisterNetworkCallback(callback) }
}
