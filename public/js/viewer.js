// three.js viewer for a single triangle mesh (OpenSCAD Z-up, millimeters).

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export class Viewer {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f98, 1.6));
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(1, -1.5, 2);
    this.camera.add(key);
    this.scene.add(this.camera);

    this.material = new THREE.MeshStandardMaterial({ color: 0xf2a33a, roughness: 0.55, metalness: 0.05, flatShading: false });
    this.mesh = null;
    this.grid = null;
    this.framedRadius = 0;

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    const loop = () => {
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      requestAnimationFrame(loop);
    };
    loop();
  }

  resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  // positions: Float32Array of triangle vertices (9 floats per triangle).
  // Returns the bounding box size in mm.
  setMesh(positions) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    const box = geometry.boundingBox;
    const size = box.getSize(new THREE.Vector3());

    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
    }
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.scene.add(this.mesh);
    this.updateGrid(box);

    // Reframe on the first mesh and when the model size changes a lot,
    // but keep the user's view for small changes.
    const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
    if (!this.framedRadius || radius / this.framedRadius > 1.3 || radius / this.framedRadius < 0.7) {
      this.frame(box);
    }
    return size;
  }

  updateGrid(box) {
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.geometry.dispose();
    }
    const size = box.getSize(new THREE.Vector3());
    const extent = Math.ceil((Math.max(size.x, size.y) * 1.6) / 10) * 10 + 20;
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    this.grid = new THREE.GridHelper(extent, extent / 10, dark ? 0x5b616b : 0x9aa1ab, dark ? 0x33373e : 0xd5d9de);
    this.grid.material.transparent = true;
    this.grid.material.opacity = 0.6;
    this.grid.rotation.x = Math.PI / 2;
    const center = box.getCenter(new THREE.Vector3());
    this.grid.position.set(center.x, center.y, box.min.z - 0.01);
    this.scene.add(this.grid);
  }

  frame(box = this.mesh?.geometry.boundingBox) {
    if (!box) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = box.getBoundingSphere(new THREE.Sphere()).radius || 50;
    this.framedRadius = radius;
    const distance = radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2)) * 1.05;
    const dir = new THREE.Vector3(0.9, -1.4, 1.0).normalize();
    this.camera.position.copy(center).addScaledVector(dir, distance);
    this.camera.near = distance / 100;
    this.camera.far = distance * 100;
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.controls.update();
  }
}
