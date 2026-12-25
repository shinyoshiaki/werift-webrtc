#if canImport(Network)
import Dispatch
import Network

extension TurnServer {
    /// Calls `networkChanged` whenever the network path of the device changes,
    /// until the returned monitor is cancelled.
    public func followNetworkChanges(queue: DispatchQueue = .global()) -> NWPathMonitor {
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] _ in self?.networkChanged() }
        monitor.start(queue: queue)
        return monitor
    }
}
#endif
