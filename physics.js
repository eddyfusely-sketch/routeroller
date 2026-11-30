// Virtual speed from power and gradient, with inertia.
// Speed is computed from the *real* route gradient so a climb takes as long
// as it would outdoors, regardless of the trainer-difficulty setting.

export class RiderPhysics {
  constructor({ totalMass = 84, cda = 0.32, crr = 0.004, rho = 1.225, drivetrain = 0.976 } = {}) {
    Object.assign(this, { totalMass, cda, crr, rho, drivetrain });
    this.v = 0; // m/s
  }

  step(power, grade, dt) {
    const g = 9.81;
    const m = this.totalMass;
    const theta = Math.atan(grade);
    const fGravity = m * g * Math.sin(theta);
    const fRolling = this.crr * m * g * Math.cos(theta);
    const fAero = 0.5 * this.rho * this.cda * this.v * this.v;
    const fDrive = power > 0 ? (power * this.drivetrain) / Math.max(this.v, 1.5) : 0;
    const a = (fDrive - fGravity - fRolling - fAero) / (m + 1.5); // +1.5 kg ≈ wheel rotational inertia
    this.v = Math.max(0, this.v + a * dt);
    return this.v;
  }
}
