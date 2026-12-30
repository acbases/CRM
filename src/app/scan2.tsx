import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
} from 'react-native';

import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Location from 'expo-location';
import { useRouter, useLocalSearchParams, useFocusEffect } from 'expo-router';
import { BASE_URL } from '../config/api';
import { useAuth } from '@/context/AuthContext';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

// Âge maximum accepté pour une position (en ms) au moment du scan
const MAX_LOCATION_AGE = 30 * 1000;
// Délai max pour obtenir une position fraîche
const LOCATION_TIMEOUT = 20 * 1000;

type UserLocation = {
  latitude: number;
  longitude: number;
  timestamp: number;
};

export default function Scan2Screen() {
  const router = useRouter();
  const { body } = useLocalSearchParams();
  let visite: {
    idClient: number;
    idutilisateur: number;
    idcategorie: number;
    date: string;
    statut: number;
    type: number;
    idtype: number;
    object: string;
  } | null = null;
  if (typeof body === 'string' && body) {
    try {
      visite = JSON.parse(body);
    } catch (err) {
      console.log('scan2: body param invalide', err);
      visite = null;
    }
  }

  const [permission, requestPermission] = useCameraPermissions();

  const [scanned, setScanned] = useState(false);
  const [loadingLocation, setLoadingLocation] = useState(true);
  const { user } = useAuth();

  const [userLocation, setUserLocation] = useState<UserLocation | null>(null);

  // Indique si l'écran est actuellement affiché (évite les setState après sortie)
  const isActiveRef = useRef(false);
  // Abonnement GPS en cours, pour pouvoir l'arrêter
  const watchRef = useRef<Location.LocationSubscription | null>(null);

  const stopWatch = () => {
    watchRef.current?.remove();
    watchRef.current = null;
  };

  // ===================== GPS SANS CACHE =====================
  // On écoute le GPS et on ne garde que la première position produite
  // APRÈS le début de la demande : une position en cache est ignorée.
  const getFreshLocation = (): Promise<UserLocation> => {
    return new Promise(async (resolve, reject) => {
      const startTime = Date.now();
      let done = false;

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        stopWatch();
        reject(new Error('Délai GPS dépassé'));
      }, LOCATION_TIMEOUT);

      try {
        stopWatch();
        watchRef.current = await Location.watchPositionAsync(
          {
            accuracy: Location.Accuracy.BestForNavigation,
            timeInterval: 1000,
            distanceInterval: 0,
          },
          (loc) => {
            if (done) return;
            // Ignore toute position antérieure à la demande (cache)
            if (loc.timestamp < startTime - 1000) return;

            done = true;
            clearTimeout(timer);
            stopWatch();
            resolve({
              latitude: loc.coords.latitude,
              longitude: loc.coords.longitude,
              timestamp: loc.timestamp,
            });
          }
        );
      } catch (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stopWatch();
        reject(err);
      }
    });
  };

  const initLocation = async (): Promise<UserLocation | null> => {
    try {
      setLoadingLocation(true);
      setUserLocation(null); // on efface l'ancienne position

      const { status } = await Location.requestForegroundPermissionsAsync();

      if (status !== 'granted') {
        Alert.alert('Erreur', 'Permission GPS refusée');
        return null;
      }

      const loc = await getFreshLocation();

      if (isActiveRef.current) {
        setUserLocation(loc);
      }
      return loc;
    } catch (err) {
      console.log(err);
      if (isActiveRef.current) {
        Alert.alert('Erreur', 'Impossible de récupérer la position GPS');
      }
      return null;
    } finally {
      if (isActiveRef.current) {
        setLoadingLocation(false);
      }
    }
  };

  // ===================== À CHAQUE AFFICHAGE DE L'ÉCRAN =====================
  // useFocusEffect se déclenche à chaque fois qu'on revient sur la page
  // (contrairement à useEffect([]) qui ne s'exécute qu'au premier montage).
  useFocusEffect(
    useCallback(() => {
      isActiveRef.current = true;
      setScanned(false);

      if (!permission?.granted) {
        requestPermission();
      }
      initLocation();

      return () => {
        isActiveRef.current = false;
        stopWatch();
      };
    }, [])
  );

  // ===================== DISTANCE =====================
  const getDistance = (
    lat1: number,
    lon1: number,
    lat2: number,
    lon2: number
  ) => {
    const R = 6371e3; // rayon de la Terre en mètres
    const toRad = (v: number) => (v * Math.PI) / 180;

    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);

    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) *
        Math.sin(dLon / 2);

    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

    return R * c;
  };

  // ===================== SCAN QR =====================
  const handleBarCodeScanned = async ({ data }: { data: string }) => {
    if (scanned) return;

    setScanned(true);

    try {
      const qr = JSON.parse(data);

      // Si la position est absente ou trop ancienne, on la redemande
      let location = userLocation;
      if (!location || Date.now() - location.timestamp > MAX_LOCATION_AGE) {
        location = await initLocation();
      }

      if (!location) {
        Alert.alert('Erreur', 'GPS non disponible');
        setScanned(false);
        return;
      }

      const distance = getDistance(
        location.latitude,
        location.longitude,
        qr.latitude,
        qr.longitude
      );

      console.log('Distance:', distance);

      if (distance <= 50) {
        Alert.alert('OK', 'Client validé');

        if (!user?.id) {
          Alert.alert('Erreur', 'Utilisateur non connecté');
          return;
        }

        try {
          const body = {
            idclient: qr.id,
            idutilisateur: user.id,
            idcategorie: visite?.idcategorie ?? 4,
            date: visite?.date ?? new Date().toISOString().split('T')[0],
            statut: 0,
            type: visite?.idcategorie ?? 1,
            idtype: visite?.idtype ?? 2,
            object: visite?.object ?? null,
          };

          const response = await fetchWithTimeout(`${BASE_URL}/visite`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify(body),
          });

          console.log('Status:', response.status);

          const text = await response.text();
          console.log('Réponse brute:', text);

          let result;

          console.log('TEXT VISITE :', text);

          try {
            result = JSON.parse(text);
            console.log('RESULTAT VISITE :', result);
          } catch {
            throw new Error('Réponse serveur invalide');
          }

          if (!response.ok) {
            throw new Error(result.message || 'Erreur insertion visite');
          }

          const idVisite = result.id; // à adapter selon la structure retournée

          Alert.alert('Succès', 'Visite enregistrée avec succès');

          router.push({
            pathname: '/rapportRetail',
            params: {
              idClient: qr.id,
              idVisite: idVisite,
            },
          });
        } catch (err: any) {
          Alert.alert('Erreur', err.message);
        }
      } else {
        Alert.alert(
          'Hors zone',
          `Vous êtes à ${Math.round(distance)}m du client`
        );

        setScanned(false);
      }
    } catch (err) {
      console.log(err);
      Alert.alert('Erreur', 'QR code invalide');
      setScanned(false);
    }
  };

  // ===================== PERMISSION CAMERA =====================
  if (!permission) {
    return (
      <View style={styles.center}>
        <Text>Chargement caméra...</Text>
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.center}>
        <Text>Permission caméra refusée</Text>

        <TouchableOpacity style={styles.button} onPress={requestPermission}>
          <Text style={styles.buttonText}>Autoriser caméra</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ===================== LOADING GPS =====================
  if (loadingLocation) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#d71f27" />
        <Text style={{ marginTop: 10 }}>Récupération position...</Text>
      </View>
    );
  }

  // ===================== UI =====================
  return (
    <View style={styles.container}>
      <CameraView
        style={StyleSheet.absoluteFillObject}
        barcodeScannerSettings={{
          barcodeTypes: ['qr'],
        }}
        onBarcodeScanned={scanned ? undefined : handleBarCodeScanned}
      />

      <View style={styles.overlay}>
        <Text style={styles.title}>Scanner QR Client</Text>

        <View style={styles.scanBox} />

        <Text style={styles.subtitle}>Placez le QR dans le cadre</Text>
      </View>

      {scanned && (
        <TouchableOpacity
          style={styles.resetBtn}
          onPress={() => setScanned(false)}
        >
          <Text style={{ color: '#fff' }}>Scanner à nouveau</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

// ===================== STYLE =====================
const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },

  center: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },

  button: {
    marginTop: 10,
    backgroundColor: '#d71f27',
    padding: 12,
    borderRadius: 10,
  },

  buttonText: {
    color: '#fff',
    fontWeight: 'bold',
  },

  overlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },

  title: {
    color: '#fff',
    fontSize: 22,
    fontWeight: 'bold',
    marginBottom: 30,
  },

  subtitle: {
    color: '#fff',
    marginTop: 20,
  },

  scanBox: {
    width: 250,
    height: 250,
    borderWidth: 3,
    borderColor: '#d71f27',
    borderRadius: 20,
  },

  resetBtn: {
    position: 'absolute',
    bottom: 50,
    alignSelf: 'center',
    backgroundColor: '#d71f27',
    padding: 12,
    borderRadius: 10,
  },
});