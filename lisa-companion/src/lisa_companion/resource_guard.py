"""Facade re-export for resource guard components."""
from .resource_controller import (
    ResourceController, HeadroomConfig, PressureState, Lease,
    ResidencyTracker, TelemetryRecorder, CancellationManager, PressureStateMachine,
    PRIORITY_MAP, controller
)
__all__ = ["ResourceController","HeadroomConfig","PressureState","Lease","ResidencyTracker","TelemetryRecorder","CancellationManager","PressureStateMachine","PRIORITY_MAP","controller"]
