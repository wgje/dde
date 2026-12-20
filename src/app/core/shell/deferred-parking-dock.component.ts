import { Component } from '@angular/core';
import { ParkingDockComponent } from '../../features/parking/parking-dock.component';

@Component({
  selector: 'app-deferred-parking-dock',
  standalone: true,
  imports: [ParkingDockComponent],
  template: `@defer (on timer(300)) { <app-parking-dock /> }`,
})
export class DeferredParkingDockComponent {}
