package ai.dispatchlabs.wear

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.spec.ECGenParameterSpec
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.security.auth.x500.X500Principal

/** A gateway accepts this app's client certificate. The signing key never leaves the watch. */
internal class Gateway(val origin: String) {
    val sockets by lazy {
        val keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm())
        keys.init(store(), null)
        SSLContext.getInstance("TLS").apply { init(keys.keyManagers, null, null) }.socketFactory
    }

    companion object {
        private const val ALIAS = "dispatch-gateway"
        private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

        @Synchronized fun certificate(): String {
            val store = store()
            if (!store.containsAlias(ALIAS)) {
                val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
                generator.initialize(KeyGenParameterSpec.Builder(ALIAS,
                    KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    // TLS signs a precomputed digest. SHA-256 also signs the public certificate.
                    .setDigests(KeyProperties.DIGEST_NONE, KeyProperties.DIGEST_SHA256)
                    .setCertificateSubject(X500Principal("CN=Dispatch Wear"))
                    .build())
                generator.generateKeyPair()
            }
            return Base64.encodeToString(store.getCertificate(ALIAS).encoded, Base64.NO_WRAP)
        }

        fun enrolled() = store().containsAlias(ALIAS)
    }
}
